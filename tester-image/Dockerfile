# Tester sandbox image (dev). Runs the zero-dependency checker harness on plain Node 24 (type stripping).
# Production pins this by digest and records it in every report (judge_run.tester_image_digest).
FROM node:24-alpine
RUN addgroup -S tester && adduser -S -G tester tester \
 && mkdir -p /work/state /work/out && chown -R tester:tester /work
USER tester
WORKDIR /work
CMD ["sleep", "infinity"]
