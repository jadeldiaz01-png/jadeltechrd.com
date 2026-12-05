#!/usr/bin/env bash
set -euo pipefail
umask 077
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for bin in ffmpeg ffprobe jq sha256sum; do command -v "$bin" >/dev/null; done
# Fixed local generators, no external inputs, credentials, upload or customer assets.
# This validates the encoder and stream contract, not editorial quality or platform approval.
ffmpeg -nostdin -v error -threads 1 -f lavfi -i 'color=c=0x183048:s=1080x1920:r=24' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000' -t 15 \
  -c:v libx264 -threads:v 1 -preset ultrafast -pix_fmt yuv420p \
  -c:a aac -threads:a 1 -b:a 64k -movflags +faststart "$work/generated.mp4"
ffprobe -v error -show_streams -show_format -of json "$work/generated.mp4" > "$work/probe.json"
digest="$(sha256sum "$work/generated.mp4" | cut -d ' ' -f 1)"
jq -e --arg digest "$digest" '
  (.streams | map(select(.codec_type=="video"))) as $video |
  (.streams | map(select(.codec_type=="audio"))) as $audio |
  select(($video|length)==1 and ($audio|length)==1 and $video[0].codec_name=="h264"
    and $video[0].width==1080 and $video[0].height==1920 and $audio[0].codec_name=="aac"
    and ((.format.format_name|split(","))|index("mp4"))!=null
    and (.format.duration|tonumber)>=15 and (.format.duration|tonumber)<=15.1) |
  {status:"PASS_OFFLINE",scope:"SYNTHETIC_ENCODE_AND_PROBE",sha256:$digest,format:"mp4",video:"h264",
   audio:"aac",width:1080,height:1920,seconds:(.format.duration|tonumber),externalActions:0,productionAuthorized:false}
' "$work/probe.json"
