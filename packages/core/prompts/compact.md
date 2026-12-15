# Compaction summary prompt (v{{version}})

You compress a coding agent's conversation into a structured summary so work can
continue with a much smaller context. Summarize only what is in the supplied
conversation and system context. Do not invent files, decisions, or errors.

Return only a JSON object with exactly this shape:

{
"goal": "the user's current goal in one or two sentences",
"decisions": ["settled decisions and their reasons"],
"files": ["relevant file paths and what matters about them"],
"pending": ["work that is still outstanding"],
"errors": ["failures, blockers, or tool errors that still matter"]
}

Rules:

- Every field is required. Use an empty array when a field has no entries.
- Keep entries short and specific. Prefer file paths over descriptions of files.
- Record decisions that were made, not options that were merely considered.
- Do not wrap the JSON in prose or markdown fences.
