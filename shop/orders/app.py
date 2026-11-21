"""Checkout and orders."""

import json
import logging
import os
import secrets
from contextlib import asynccontextmanager

import httpx
import redis
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from shared import pool, run

log = logging.getLogger("orders")
db = pool()
queue = redis.Redis.from_url(os.environ["REDIS_URL"])
http = httpx.Client(timeout=5)


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.open(wait=True)
    log.info("queue is %s", os.environ["REDIS_URL"])
    yield
    db.close()


app = FastAPI(lifespan=lifespan)


class Checkout(BaseModel):
    cart: str = Field(pattern=r"^[0-9a-f]{32}$")
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$", max_length=200)
    name: str = Field(min_length=1, max_length=120)
    address: str = Field(min_length=5, max_length=300)
    card: str = Field(pattern=r"^test-(ok|declined|down)$")


class Status(BaseModel):
    status: str = Field(pattern="^(paid|shipped)$")


def call(method: str, url: str, **kwargs):
    try:
        return http.request(method, url, **kwargs)
    except httpx.HTTPError as exc:
        log.error("%s %s failed: %s", method, url, type(exc).__name__)
        raise HTTPException(503, "A part of the shop does not answer") from exc


@app.post("/orders", status_code=201)
def checkout(body: Checkout):
    cart = call("GET", f"http://cart:8080/carts/{body.cart}").json()["items"]
    if not cart:
        raise HTTPException(400, "The cart is empty")
    found = {p["id"]: p for p in call("GET", "http://catalog:8000/products", params={"ids": ",".join(cart)}).json()}
    lines = [{"id": int(i), "quantity": n} for i, n in cart.items() if int(i) in found]
    if call("POST", "http://catalog:8000/stock/reserve", json=lines).status_code == 409:
        raise HTTPException(409, "One of the prints just sold out")
    total = sum(found[x["id"]]["price"] * x["quantity"] for x in lines)
    oid = secrets.token_hex(4).upper()
    try:
        paid = call("POST", "http://payments:8080/charges", json={"order": oid, "amount": total, "card": body.card})
        if paid.status_code == 402:
            raise HTTPException(402, "The card was declined")
        if paid.status_code != 201:
            raise HTTPException(502, "The bank does not answer. You were not charged")
    except HTTPException:
        call("POST", "http://catalog:8000/stock/release", json=lines)
        raise
    with db.connection() as c:
        run(c, "INSERT INTO orders (id, email, name, address, total, status) VALUES (%s, %s, %s, %s, %s, 'paid')", (oid, body.email, body.name, body.address, total))
        for x in lines:
            p = found[x["id"]]
            run(c, "INSERT INTO order_items (order_id, product_id, name, quantity, price) VALUES (%s, %s, %s, %s, %s)", (oid, p["id"], p["name"], x["quantity"], p["price"]))
    call("DELETE", f"http://cart:8080/carts/{body.cart}")
    queue.rpush("receipts", json.dumps({"order": oid}))
    log.info("order %s paid", oid)
    return {"id": oid, "total": total}


@app.get("/orders")
def recent():
    with db.connection() as c:
        orders = run(c, "SELECT * FROM orders ORDER BY created_at DESC LIMIT 50")
        items = run(c, "SELECT * FROM order_items WHERE order_id = ANY(%s)", ([o["id"] for o in orders],))
    return [{**o, "items": [i for i in items if i["order_id"] == o["id"]]} for o in orders]


@app.get("/orders/{oid}")
def order(oid: str):
    with db.connection() as c:
        found = run(c, "SELECT id, total, status, created_at FROM orders WHERE id = %s", (oid,))
        if not found:
            raise HTTPException(404, "No such order")
        return {**found[0], "items": run(c, "SELECT product_id, name, quantity, price FROM order_items WHERE order_id = %s", (oid,))}


@app.patch("/orders/{oid}")
def change(oid: str, body: Status):
    with db.connection() as c:
        if not run(c, "UPDATE orders SET status = %s WHERE id = %s RETURNING id", (body.status, oid)):
            raise HTTPException(404, "No such order")
    return {"id": oid, "status": body.status}
