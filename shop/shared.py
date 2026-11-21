"""What the Python services share: logging, and database calls that log their time."""

import logging
import os
import time

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("shop.db")


def pool() -> ConnectionPool:
    return ConnectionPool(os.environ["DATABASE_URL"], min_size=1, max_size=8, open=False, kwargs={"row_factory": dict_row})


def run(conn, sql: str, args=()):
    start = time.perf_counter()
    cur = conn.execute(sql, args)
    rows = cur.fetchall() if cur.description else []
    log.info("%s (%.1f ms)", " ".join(sql.split()), (time.perf_counter() - start) * 1000)
    return rows
