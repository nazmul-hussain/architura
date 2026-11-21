"""Products and stock."""

from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from shared import pool, run

db = pool()


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.open(wait=True)
    yield
    db.close()


app = FastAPI(lifespan=lifespan)


class Line(BaseModel):
    id: int
    quantity: int = Field(ge=1, le=20)


class Change(BaseModel):
    price: int | None = Field(None, gt=0, le=1_000_000)
    stock: int | None = Field(None, ge=0, le=100_000)


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/products")
def products(series: str = "", q: str = "", ids: str = ""):
    with db.connection() as c:
        if ids:
            wanted = [int(i) for i in ids.split(",") if i.isdigit()]
            return run(c, "SELECT * FROM products WHERE id = ANY(%s) ORDER BY id", (wanted,))
        return run(c, "SELECT * FROM products WHERE (%s = '' OR series = %s) AND (name || ' ' || artist) ILIKE %s ORDER BY id", (series, series, f"%{q}%"))


@app.get("/products/{slug}")
def product(slug: str):
    with db.connection() as c:
        found = run(c, "SELECT * FROM products WHERE slug = %s", (slug,))
    if not found:
        raise HTTPException(404, "No such print")
    return found[0]


@app.get("/products/{slug}/related")
def related(slug: str):
    with db.connection() as c:
        near = run(c, "SELECT id FROM products WHERE slug <> %s ORDER BY abs(price - (SELECT price FROM products WHERE slug = %s)), id LIMIT 6", (slug, slug))
        return [run(c, "SELECT * FROM products WHERE id = %s", (r["id"],))[0] for r in near]


@app.patch("/products/{pid}")
def change(pid: int, body: Change):
    with db.connection() as c:
        found = run(c, "UPDATE products SET price = coalesce(%s, price), stock = coalesce(%s, stock) WHERE id = %s RETURNING *", (body.price, body.stock, pid))
    if not found:
        raise HTTPException(404, "No such print")
    return found[0]


@app.post("/stock/reserve")
def reserve(lines: list[Line]):
    with db.connection() as c:  # one transaction: all lines or none
        for line in sorted(lines, key=lambda x: x.id):
            if not run(c, "UPDATE products SET stock = stock - %s WHERE id = %s AND stock >= %s RETURNING id", (line.quantity, line.id, line.quantity)):
                raise HTTPException(409, "Not enough stock")
    return {"reserved": True}


@app.post("/stock/release")
def release(lines: list[Line]):
    with db.connection() as c:
        for line in sorted(lines, key=lambda x: x.id):
            run(c, "UPDATE products SET stock = stock + %s WHERE id = %s", (line.quantity, line.id))
    return {"released": True}
