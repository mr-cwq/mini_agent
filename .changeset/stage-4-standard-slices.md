---
"@mini-agent/providers": minor
---

Implement the remaining standard Chat Completions slices for
`openai-compatible`: structured output (`json_object` and `json_schema`) with
bounded name validation and strict-schema preflight without schema rewriting;
streaming URL citation annotations normalized with bounded cumulative caps;
explicit/auto prompt-caching modes with system/message breakpoints, TTL and
count validation, and content-part normalization (`cache.mode: "off"` sends no
cache hint but cannot disable provider-side implicit caching); and standard multimodal
input mapping for image, document, and audio sources with fail-closed
artifact/tool-result-attachment preflight and history mapping. Standard
capabilities now advertise structured output, citations, prompt caching, and
all input modalities.