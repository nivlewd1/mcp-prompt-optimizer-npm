'use strict';
// node tests/ask-and-assert-check.js — no network, no API key.
const assert = require('assert');
const { formatClarification, buildQuickEvaluateBody, IMPROVES } = require('../lib/ask-and-assert');
const { MCPPromptOptimizer } = require('../index.js');

// question step output
const t = formatClarification({
  clarification_questions: [{ question: 'Who is it for?' }, 'What format?'],
  suggested_prompt_structure: 'write an email (Who is it for?: [Q1]; What format?: [Q2])',
});
assert(/1\. Who is it for\?/.test(t) && /2\. What format\?/.test(t));
assert(t.includes('[Q1]') && /skip_questions: true/.test(t) && /nothing was charged/.test(t));

// quick-evaluate body: old call shape keeps the old rubric
assert.deepStrictEqual(buildQuickEvaluateBody({ prompt: 'p', original_prompt: 'o' }),
  { prompt: 'p', original_prompt: 'o', assertions: [{ type: 'llm-rubric', value: IMPROVES, weight: 1.0 }] });
// caller assertions pass through with threshold/strict/expected_output
const a = [{ type: 'contains', value: 'JSON' }];
assert.deepStrictEqual(buildQuickEvaluateBody({ prompt: 'p', assertions: a, threshold: 0.9, strict: true, expected_output: 'x' }),
  { prompt: 'p', assertions: a, threshold: 0.9, strict: true, expected_output: 'x' });
// prompt only: backend default rubric
assert.deepStrictEqual(buildQuickEvaluateBody({ prompt: 'p' }), { prompt: 'p' });

// formatter shows the backend notice instead of claiming an optimization
const s = Object.create(MCPPromptOptimizer.prototype);
const out = s.formatOptimizationResult({ optimized_prompt: 'same', confidence_score: 0, notice_kind: 'failed',
  user_notice: 'The optimizer could not finish this run.' }, { detectedContext: 'x' });
assert(/Returned As Is/.test(out) && /could not finish/.test(out) && !/🎯 Optimized Prompt/.test(out));

// tool schema exposes the new inputs
const src = require('fs').readFileSync(require.resolve('../index.js'), 'utf8');
assert(/skip_questions:/.test(src) && /ask_questions = args\.skip_questions !== true/.test(src));
console.log('ask-and-assert-check: all passed');
// handler end to end with the real backend clarification response (fixture recorded 2026-12-17 from the live gate)
(async () => {
  const KM = require('../lib/api-key-manager');
  const Cls = KM.CloudApiKeyManager || KM;
  Cls.prototype.validateApiKey = async () => ({ valid: true, mock_mode: false });
  const fx = require('./fixtures/mcp-clarification-response.json');
  const s2 = Object.create(MCPPromptOptimizer.prototype);
  s2.apiKey = 'sk-opt-test'; s2.developmentMode = false; s2.bayesianOptimizationEnabled = false;
  const sent = [];
  s2.callBackendAPI = async (ep, body) => { sent.push([ep, body]); return ep.includes('detect') ? { primary_context: 'human_communication' } : fx; };
  const r1 = await s2.handleOptimizePrompt({ prompt: 'write me a cover letter' });
  const opt1 = sent.find(([ep]) => ep.includes('optimize'));
  assert.strictEqual(opt1[1].ask_questions, true);
  assert(/What job or company/.test(r1.content[0].text) && r1.content[0].text.includes('[Q3]'));
  sent.length = 0;
  s2.callBackendAPI = async (ep, body) => { sent.push([ep, body]); return ep.includes('detect') ? { primary_context: 'x' } : { optimized_prompt: 'better', confidence_score: 0.9, metadata: {} }; };
  const r2 = await s2.handleOptimizePrompt({ prompt: 'filled prompt', skip_questions: true });
  assert.strictEqual(sent.find(([ep]) => ep.includes('optimize'))[1].ask_questions, false);
  assert(/🎯 Optimized Prompt/.test(r2.content[0].text));
  // backend unreachable: prompt back unchanged with a notice, never local rule templates
  s2.callBackendAPI = async (ep) => { if (ep.includes('detect')) return { primary_context: 'x' }; throw new Error('Network timeout'); };
  const r3 = await s2.handleOptimizePrompt({ prompt: 'keep me exactly', skip_questions: true });
  assert(/Returned As Is/.test(r3.content[0].text) && r3.content[0].text.includes('keep me exactly') && !/rule templates/.test(r3.content[0].text));
  console.log('ask-and-assert-check: handler e2e passed');
})().catch(e => { console.error(e); process.exit(1); });
