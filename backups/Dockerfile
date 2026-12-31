FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && apt-get install -y --no-install-recommends age python3-boto3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY scripts/openbao-backup.py /opt/scripts/
COPY backups/scheduled.py /opt/backups/
USER 10001:10001
RUN python3 -IB -c 'from botocore.config import Config; Config(request_checksum_calculation="when_required")' && age --version
ENTRYPOINT ["python3","-IB","/opt/backups/scheduled.py"]
