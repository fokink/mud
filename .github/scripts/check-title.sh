#!/bin/sh
title=${1-}
case "$title" in
  *[[:cntrl:]]*) printf '%s\n' '标题必须是单行文本，不能包含控制字符' >&2; exit 1 ;;
esac

types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
scope='(\([^()[:space:]]+\))?'
subject='[^[:space:]].{0,70}[^[:space:]]'
if ! printf '%s\n' "$title" | grep -Eq "^($types)$scope!?: $subject\$"; then
  printf '%s\n' '标题格式：<type>(<scope>): <主题>，scope 可省略，主题为 2 至 72 个字符' >&2
  printf 'type：%s\n' "$types" >&2
  exit 1
fi
