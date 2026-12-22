ARG APP_IMAGE=rovertheater2:test
FROM ${APP_IMAGE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium chromium-driver python3-selenium \
    && rm -rf /var/lib/apt/lists/* \
    && chown node:node /media
# The lab attaches its libraries as plain folders under /media.
COPY workflow.py /opt/rt2-browser/workflow.py
USER node
CMD ["python3", "-u", "/opt/rt2-browser/workflow.py"]
