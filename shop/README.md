# Halden Prints

A small e-commerce platform to try Architura on. The shop knows nothing about Architura: no library,
no special log lines. Each service logs in a different style, as in many real systems.

| Service | What it does | How it logs |
|---|---|---|
| web | nginx, the website | access lines with the time |
| gateway | Node, the only door to the backend | JSON with request ids |
| catalog | FastAPI, prints and stock | uvicorn lines and SQL with times |
| cart | Node, carts in Redis | key=value |
| orders | FastAPI, checkout | uvicorn lines, HTTP client lines, SQL |
| payments | Node, stands in for a bank | a format of its own |
| receipts | Python worker, fed by a Redis queue | job lines |

## Run it

    docker compose up -d --build                 # the shop, http://localhost:4000
    docker compose --profile traffic up -d       # and a pretend customer
    node ../plugin/bin/architura.mjs            # Architura, http://localhost:4780

    docker compose stop visitors                 # only your own clicks
    docker compose --profile traffic down        # stop everything (add -v to forget the orders)

The staff page is http://localhost:4000/staff. It has no sign-in: this is a demo on your own machine,
so do not put it on a public server.
