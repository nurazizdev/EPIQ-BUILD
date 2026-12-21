# Tester sandbox image (dev). Runs the zero-dependency checker harness on plain Node 24 (type stripping),
# plus the stage tools: k6 for load tests (stage 5a) and Schemathesis for contract fuzzing (stage 3a).
# Not pinned by digest yet: base images are pinned by tag. Reports record the image id it ran as
# (provenance.testerImage); pinning by digest is planned with the platform (THREAT_MODEL T20).
# Keep tool versions and the pins below in sync with packages/runner/src/e2b.ts (SCHEMATHESIS_CONSTRAINTS;
# a test compares them). Schemathesis's dependencies are pinned by version, not by hash.
FROM grafana/k6:2.4.0 AS k6

FROM node:24-alpine
RUN apk add --no-cache python3 py3-pip \
 && printf '%s\n' \
      anyio==4.16.0 certifi==2026.11.20 charset-normalizer==3.5.3 click==8.5.1 \
      graphql-core==3.3.2 harfile==0.7.1 hypothesis==6.177.1 hypothesis-graphql==0.13.7 \
      idna==3.22 iniconfig==2.3.1 jsonschema_rs==0.66.1 markdown-it-py==4.4.0 \
      MarkupSafe==3.0.4 mdurl==0.1.2 packaging==26.4 pluggy==1.7.0 \
      Pygments==2.21.0 pyrate-limiter==4.6.0 pytest==9.2.0 PyYAML==6.0.5 \
      requests==2.34.2 rich==15.0.0 sortedcontainers==2.4.0 tomli==2.5.0 \
      typing_extensions==4.16.0 urllib3==2.8.1 Werkzeug==3.1.9 \
      > /tmp/pins.txt \
 && pip install --no-cache-dir --break-system-packages --root-user-action=ignore -c /tmp/pins.txt schemathesis==4.36.4 \
 && rm /tmp/pins.txt \
 && addgroup -S tester && adduser -S -G tester tester \
 && mkdir -p /work/state /work/out && chown -R tester:tester /work
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
USER tester
WORKDIR /work
CMD ["sleep", "infinity"]
