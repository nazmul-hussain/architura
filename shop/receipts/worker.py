"""Sends receipts in the background. It only pretends to: no mail leaves this machine."""

import json
import logging
import os
import random
import time

import redis

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("receipts")
queue = redis.Redis.from_url(os.environ["REDIS_URL"])
log.info("waiting for jobs on %s", os.environ["REDIS_URL"])
while True:
    try:
        job = json.loads(queue.blpop("receipts")[1])
    except redis.ConnectionError as exc:
        log.warning("queue lost: %s", exc)
        time.sleep(2)
        continue
    start = time.perf_counter()
    time.sleep(random.uniform(0.2, 0.7))  # the mail server
    log.info("Job receipts.send_receipt[%s] succeeded in %.2fs", job["order"], time.perf_counter() - start)
