#!/bin/sh
case "${1:-}" in
  agent) exec httpd -f -p 4300 -h /www ;;
  node-ctl) exec httpd -f -p 4301 -h /www ;;
  udp) exec sh -c 'nc -lu -p 8189 > /tmp/got' ;;
  *) exec sleep 2147483647 ;;
esac
