#!/usr/bin/env bash
# Stable PTY specimen; no input, cursor blink, environment-dependent glyph output or model.
set -eu
printf '\033[2J\033[H\033[?25l'
for row in {1..16}; do
  printf '\033[%d;4H\033[1m%02d\033[0m  %s  \033[36m%s\033[0m  \033[33m%s\033[0m' \
    "$((row + 3))" "$row" 'AaBbCc0123456789 +=<>[]' '╭─┬─╮ │ ░▒▓█' 'Il1i0Oo. :,;'
done
exec /bin/sleep infinity
