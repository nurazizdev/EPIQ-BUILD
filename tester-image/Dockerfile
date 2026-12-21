# Tester sandbox image (dev). Runs the zero-dependency checker harness on plain Node 24 (type stripping),
# plus the stage tools: k6 for load tests (stage 5a) and Schemathesis for contract fuzzing (stage 3a).
# Not pinned by digest yet: base images are pinned by tag. Reports record the image id it ran as
# (provenance.testerImage); pinning by digest is planned with the platform (THREAT_MODEL T20).
# Keep tool versions in sync with buildE2BTemplates in packages/runner/src/e2b.ts.
FROM grafana/k6:2.4.0 AS k6

FROM node:24-alpine
RUN apk add --no-cache python3 py3-pip \
 && pip install --no-cache-dir --break-system-packages --root-user-action=ignore schemathesis==4.36.4 \
 && addgroup -S tester && adduser -S -G tester tester \
 && mkdir -p /work/state /work/out && chown -R tester:tester /work
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
USER tester
WORKDIR /work
CMD ["sleep", "infinity"]
