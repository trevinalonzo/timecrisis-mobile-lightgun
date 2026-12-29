#!/bin/bash
# usage: getwin.sh PID  -> prints window id of onscreen layer-0 window owned by PID with largest area
pid=$1
swift "$(dirname "$0")/winlist.swift" "$pid" 2>/dev/null | awk '
/layer=0/ && /onscreen=true/ {
  # parse bounds WxH at end: bounds=x,y WxH
  for (i=1;i<=NF;i++) if ($i ~ /^win=/) { split($i,a,"="); w=a[2] }
  for (i=1;i<=NF;i++) if ($i ~ /x[0-9]+$/) { split($i,b,"x"); area=b[1]*b[2] }
  if (area > best) { best=area; bestw=w }
}
END { if (bestw != "") print bestw }'
