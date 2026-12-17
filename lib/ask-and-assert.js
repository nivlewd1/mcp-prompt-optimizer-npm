'use strict';
// Question step (optimize_prompt) and assertion request body (run_quick_evaluation).

const IMPROVES = 'The optimized prompt is clearer, more specific, and better achieves the original intent than the input prompt.';

// intent_formation as returned by /api/v1/mcp/optimize when ask_questions is on (same shape the website reads)
function formatClarification(intent) {
  const qs = (intent.clarification_questions || []).map(q => (typeof q === 'string' ? q : q.question)).filter(Boolean);
  let out = '# ❓ A Few Questions First\n\n';
  out += 'This prompt is too vague to rewrite well. **Ask the user these questions** (nothing was charged):\n\n';
  qs.forEach((q, i) => { out += `${i + 1}. ${q}\n`; });
  const tmpl = intent.suggested_prompt_structure;
  if (tmpl) {
    out += '\nThen put each answer in place of its [Q1], [Q2]... marker in this template:\n\n```\n' + tmpl + '\n```\n';
  }
  out += '\nCall `optimize_prompt` again with the filled prompt and `skip_questions: true`. ';
  out += 'If the user would rather not answer, call again with the original prompt and `skip_questions: true`.\n';
  return out;
}

function buildQuickEvaluateBody(args) {
  const body = { prompt: args.prompt };
  if (args.original_prompt) body.original_prompt = args.original_prompt;
  if (Array.isArray(args.assertions) && args.assertions.length > 0) {
    body.assertions = args.assertions;
  } else if (args.original_prompt) {
    body.assertions = [{ type: 'llm-rubric', value: IMPROVES, weight: 1.0 }];
  } // neither: the backend's context-aware default rubric
  if (args.expected_output) body.expected_output = args.expected_output;
  if (typeof args.threshold === 'number') body.threshold = args.threshold;
  if (typeof args.strict === 'boolean') body.strict = args.strict;
  return body;
}

module.exports = { formatClarification, buildQuickEvaluateBody, IMPROVES };
