#!/usr/bin/env bash
# The test runner of the workflow benchmark: every task takes TASK_SECONDS and passes.
for _ in "$@"; do sleep "${TASK_SECONDS:-1}"; done
