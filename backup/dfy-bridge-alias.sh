#!/bin/sh
for i in $(seq 1 30); do
  IF=$(ip -o addr show | awk '$4 ~ /^172\.18\.0\.1\// {print $2; exit}')
  [ -n "$IF" ] && break
  sleep 2
done
[ -n "$IF" ] && ip addr add 172.17.0.1/32 dev "$IF" 2>/dev/null
exit 0
