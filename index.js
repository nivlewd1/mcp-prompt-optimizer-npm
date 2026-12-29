#!/usr/bin/env node

/**
 * MCP Prompt Optimizer - Professional Cloud-Based MCP Server
 * Production-grade with AG-UI real-time features, enhanced network resilience, 
 * development mode, and complete backend alignment
 * 
 * Version: see package.json. 24 tools (23 by default; get_optimization_insights needs ENABLE_BAYESIAN_OPTIMIZATION=true);
 * each carries MCP annotations (lib/tool-annotations.js).
 */

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CloudApiKeyManager = require('./lib/api-key-manager');
const { formatQuickEvaluation } = require('./lib/format-evaluation');
const { formatClarification, buildQuickEvaluateBody } = require('./lib/ask-and-assert');
const { resolveOutputDir } = require('./lib/output-path');
const { withAnnotations } = require('./lib/tool-annotations');
const packageJson = require('./package.json');
const OPTIMIZATION_TEMPLATES = require('./lib/optimization-templates.json');

const API_KEYS_PREFIX = '/api/v1/api-keys';
const MCP_PREFIX = '/api/v1/mcp';

const ENDPOINTS = {
  /** Detect AI context (POST) — MCP endpoint, API-key auth */
  DETECT_CONTEXT:      `${MCP_PREFIX}/detect-context`,

  /** Prompt optimization (POST) — MCP endpoint, API-key auth */
  OPTIMIZE:            `${MCP_PREFIX}/optimize`,

  /** CRUD on templates — MCP endpoints, API-key auth */
  TEMPLATE: {
    /** Create (POST) */
    CREATE:            `${MCP_PREFIX}/templates`,

    /** Read (GET) */
    GET:               (id) => `${MCP_PREFIX}/templates/${id}`,

    /** Update (PATCH) */
    UPDATE:            (id) => `${MCP_PREFIX}/templates/${id}`,

    /** Delete (DELETE) */
    DELETE:            (id) => `${MCP_PREFIX}/templates/${id}`,
  },

  /** Search templates (GET) — MCP endpoint, API-key auth */
  SEARCH_TEMPLATES:    `${MCP_PREFIX}/templates`,

  /** Quota status (GET) — MCP endpoint, API-key auth */
  QUOTA_STATUS:        `${MCP_PREFIX}/quota-status`,

  /** Validate API key (POST) — standard api-keys router */
  VALIDATE_KEY:        `${API_KEYS_PREFIX}/validate`,

  /** Bayesian insights (GET) */
  ANALYTICS_BAYESIAN_INSIGHTS:
    '/api/v1/analytics/bayesian-insights',

  /** AG‑UI status (GET) */
  AGUI_STATUS:         '/api/status',

  /** Prompt delivery by slug */
  GET_PROMPT_BY_SLUG:      (slug) => `/api/v1/prompts/${slug}`,
  COMPILE_PROMPT:          (slug) => `/api/v1/prompts/${slug}/compiled`,

  /** Template governance (versioning, publish) */
  TEMPLATE_VERSIONS:       (id) => `/api/v1/templates/${id}/versions`,
  ROLLBACK_TEMPLATE:       (id, n) => `/api/v1/templates/${id}/rollback/${n}`,
  PUBLISH_TEMPLATE:        (id) => `/api/v1/templates/${id}/publish`,

  /** Quick evaluation (stateless) */
  QUICK_EVALUATE:          '/api/v1/evaluations/quick-evaluate',

  /** Context Engineer (CE) endpoints */
  CE: {
    SOP:                     '/api/v1/context-engineer/sop',
    GENERATE_SKILL_PACKAGE:  '/api/v1/context-engineer/generate-skill-package',
    SESSION:                 (id) => `/api/v1/context-engineer/sessions/${id}`,
    TRANSFORM:               '/api/v1/context-engineer/transform',
    QUOTA:                   '/api/v1/context-engineer/quota',
    SCORE_SOP:               '/api/v1/context-engineer/score-sop',
    HARNESS_BUNDLE:         '/api/v1/context-engineer/harness-bundle',
    SOP_EXPLORE:             '/api/v1/context-engineer/sop-explore',
    SOP_BLEND:               '/api/v1/context-engineer/sop-blend',
  },
};

const DEPLOY_TARGET_ENUM = [
  "claude_code", "claude_desktop", "cursor", "copilot",
  "windsurf", "cline", "zed", "replit", "openai_agents", "ollama",
  "amazon_q", "aider", "continue_dev", "crewai",
  "codex_cli",
];

// Turn a backend error `detail` (FastAPI validation array, or a structured object) into a readable sentence.
// Error codes such as TIER_LIMIT_REACHED stay in the text because callers match on them.
function formatErrorDetail(detail) {
  if (Array.isArray(detail)) {
    return detail.map((d) => {
      if (!d || !d.msg) return JSON.stringify(d);
      const field = (d.loc || []).filter((x) => x !== 'body' && x !== 'query' && x !== 'path').join('.');
      return `${field || 'request'}: ${d.msg}`;
    }).join('; ');
  }
  if (detail && typeof detail === 'object') {
    if (Array.isArray(detail.missing_variables)) return `Missing variables: ${detail.missing_variables.join(', ')}`;
    if (detail.message) return detail.error ? `${detail.error}: ${detail.message}` : String(detail.message);
    if (Array.isArray(detail.unknown_targets)) return `${detail.error || 'UNKNOWN_DEPLOY_TARGET'}: unknown deploy target(s): ${detail.unknown_targets.join(', ')}`;
    return JSON.stringify(detail);
  }
  return detail;
}

class MCPPromptOptimizer {
  constructor() {
    this.server = new Server(
      {
        name: "mcp-prompt-optimizer",
        version: packageJson.version,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.backendUrl = process.env.OPTIMIZER_BACKEND_URL || 'https://p01--project-optimizer--fvmrdk8m9k9j.code.run';
    this.apiKey = process.env.OPTIMIZER_API_KEY;
    // SECURITY: Development mode removed - all environments require backend validation
    this.developmentMode = false;
    this.requestTimeout = parseInt(process.env.OPTIMIZER_REQUEST_TIMEOUT) || 30000;
    
    // Feature flags: enabled by default, set to 'false' to disable
    this.bayesianOptimizationEnabled = process.env.ENABLE_BAYESIAN_OPTIMIZATION === 'true';
    this.aguiFeatures = process.env.ENABLE_AGUI_FEATURES !== 'false';
    
    this.setupMCPHandlers();
  }

  setupMCPHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const baseTools = [
        {
          name: "optimize_prompt",
          description: "Rewrite a prompt so another AI model follows it better. Use when the user asks to improve, optimize or tighten a prompt. Do not use it to answer the prompt or to edit ordinary prose. Returns the rewritten prompt, or up to 3 questions when the prompt is too vague. Uses one optimization from the user's quota; questions are free.",
          inputSchema: {
            type: "object",
            properties: {
              prompt: {
                type: "string",
                description: "The prompt text to optimize"
              },
              goals: {
                type: "array",
                items: { type: "string" },
                description: "Optimization goals (e.g., 'clarity', 'conciseness', 'creativity', 'technical_accuracy', 'analytical_depth', 'creative_enhancement')",
                default: ["clarity"]
              },
              ai_context: {
                type: "string",
                enum: [
                  "human_communication", "llm_interaction", "image_generation", "technical_automation",
                  "structured_output", "code_generation", "api_automation", "data_analysis",
                  "creative_writing", "business_strategy", "technical_strategy", "academic_research",
                  "legal_compliance", "medical_healthcare", "educational_content"
                ],
                description: "The context for the AI's task (auto-detected if not specified with enhanced detection)"
              },
              enable_bayesian: {
                type: "boolean",
                description: "Deprecated: accepted for compatibility; has no effect on the hosted service",
                default: true
              },
              value_hierarchy: {
                type: "array",
                description: "Ordered list of values/constraints the optimizer must respect. NON_NEGOTIABLE entries force LLM-tier routing and inject hard constraints into the system prompt. Example: [{label:'NON_NEGOTIABLE',description:'Never suggest removing error handling'},{label:'HIGH',description:'Preserve technical terminology'}]",
                items: {
                  type: "object",
                  properties: {
                    label: {
                      type: "string",
                      enum: ["NON_NEGOTIABLE", "HIGH", "MEDIUM", "LOW"],
                      description: "Priority level for this constraint"
                    },
                    description: {
                      type: "string",
                      description: "The value or constraint to enforce during optimization"
                    }
                  },
                  required: ["label", "description"]
                }
              },
              intent_frame: {
                type: "object",
                description: "Question Method intent framing — steers optimization toward a specific angle, excludes off-topic territory, and defines what success looks like. Any non-null field floors routing to HYBRID tier minimum.",
                properties: {
                  perspective: {
                    type: "string",
                    description: "The angle or thesis to optimize from (e.g. 'growth is a retention problem, not an acquisition problem'). Gives the optimizer a north-star direction."
                  },
                  out_of_scope: {
                    type: "array",
                    items: { type: "string" },
                    description: "Topics, approaches, or angles to explicitly exclude from optimization (e.g. ['pricing strategy', 'acquisition channels'])."
                  },
                  success_definition: {
                    type: "string",
                    description: "Narrative description of what a successful optimized output achieves (e.g. 'reader understands why churn drives flat revenue even with user growth')."
                  }
                }
              },
              reasoning_effort: {
                type: "string",
                enum: ["minimal", "standard", "deep"],
                description: "How much reasoning to apply: 'minimal' biases toward faster/cheaper routing, 'standard' is the default, 'deep' biases toward the LLM tier for maximum analysis. Most useful when calling this tool programmatically in a loop or pipeline, where there's no human watching each call to decide whether it's worth paying for more depth."
              },
              execution_shape: {
                type: "string",
                enum: ["direct", "hybrid", "multi_agent"],
                description: "Execution style, independent of the tier the prompt would normally route to: 'direct' is single-pass, 'hybrid' adds rules+LLM verification, 'multi_agent' forces plan-and-execute with sub-agents regardless of the prompt's complexity. 'multi_agent' is downgraded to 'direct' on tiers without repair access — the response echoes back whichever one actually ran, so you can detect a downgrade."
              },
              skip_questions: {
                type: "boolean",
                description: "By default, a prompt too vague to rewrite well comes back with up to 3 questions for the user instead of a rewrite (free, nothing charged). Ask the user, fill the answers into the returned template, and call again with skip_questions: true. Set true in scripts and pipelines with no user to ask.",
                default: false
              }
            },
            required: ["prompt"]
          }
        },
        {
          name: "get_quota_status",
          description: "Show the user's plan and how many prompt optimizations are left. Use when they ask about usage or limits, or after a quota error. For Context Engineer credits (SOPs, skills, harness bundles), use get_ce_quota_status instead.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false }
        },
        {
          name: "create_template",
          description: "Save a prompt to the user's template library. Use when the user asks to save or keep a prompt. To change one already saved, use update_template. Returns the new template's ID.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string", description: "Title of the template" },
              description: { type: "string", description: "Description of the template" },
              original_prompt: { type: "string", description: "The original prompt text" },
              optimized_prompt: { type: "string", description: "The optimized prompt text" },
              optimization_goals: { type: "array", items: { type: "string" }, description: "Goals for this optimization (e.g., 'clarity', 'conciseness', 'creativity', 'technical_accuracy', 'analytical_depth', 'creative_enhancement')" },
              confidence_score: { type: "number", description: "Confidence score of the optimization (0.0-1.0)" },
              model_used: { type: "string", description: "Model used for optimization" },
              optimization_tier: { type: "string", description: "Tier of optimization (e.g., rules, llm, hybrid)" },
              ai_context_detected: { type: "string", description: "Detected AI context (e.g., code_generation, image_generation)" },
              is_public: { type: "boolean", default: false, description: "Whether the template is public" },
              tags: { type: "array", items: { type: "string" }, description: "Tags for the template" }
            },
            required: ["title", "original_prompt", "optimized_prompt", "confidence_score"]
          }
        },
        {
          name: "get_template",
          description: "Get one saved template in full by ID, including the original and optimized prompt. Use after search_templates or list_recent_templates, which show only previews. If you have a slug instead of an ID, use get_prompt_by_slug.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template to retrieve" }
            },
            required: ["template_id"]
          }
        },
        {
          name: "update_template",
          description: "Change fields of a saved template by ID; fields you leave out stay as they are. Use when the user asks to edit a saved template. To go back to an earlier version, use rollback_template.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template to update" },
              title: { type: "string", description: "New title for the template" },
              description: { type: "string", description: "New description for the template" },
              original_prompt: { type: "string", description: "New original prompt text" },
              optimized_prompt: { type: "string", description: "New optimized prompt text" },
              optimization_goals: { type: "array", items: { type: "string" }, description: "New optimization goals" },
              confidence_score: { type: "number", description: "New confidence score (0.0-1.0)" },
              model_used: { type: "string", description: "New model used for optimization" },
              optimization_tier: { type: "string", description: "New tier of optimization" },
              ai_context_detected: { type: "string", description: "New detected AI context" },
              is_public: { type: "boolean", description: "Whether the template is public" },
              tags: { type: "array", items: { type: "string" }, description: "New tags for the template" }
            },
            required: ["template_id"]
          }
        },
        {
          name: "delete_template",
          description: "Permanently delete a saved template by ID. Use only when the user explicitly asks to delete it, and confirm which one first. To undo an edit, use rollback_template instead.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template to delete" }
            },
            required: ["template_id"]
          }
        },
        {
          name: "search_templates",
          description: "Search the user's saved templates by keyword or filter. Use when they describe a template but you have no ID. For the newest ones with no search term, use list_recent_templates. Returns IDs and short previews; use get_template for the full text.",
          inputSchema: {
            type: "object",
            properties: {
              query: { 
                type: "string", 
                description: "Search term to filter templates by content or title" 
              },
              ai_context: {
                type: "string",
                enum: ["human_communication", "llm_interaction", "image_generation", "technical_automation", "structured_output", "code_generation", "api_automation"],
                description: "Filter templates by AI context type"
              },
              sophistication_level: {
                type: "string",
                enum: ["basic", "intermediate", "advanced", "expert"],
                description: "Filter by template sophistication level"
              },
              complexity_level: {
                type: "string",
                enum: ["simple", "moderate", "complex", "very_complex"],
                description: "Filter by template complexity level"
              },
              optimization_strategy: {
                type: "string",
                description: "Filter by optimization strategy used"
              },
              limit: {
                type: "number",
                default: 5,
                description: "Number of templates to return (1-20)"
              },
              page: {
                type: "number",
                default: 1,
                description: "Page number for pagination (use with limit to access results beyond the first page)"
              },
              sort_by: {
                type: "string",
                enum: ["created_at", "confidence_score", "usage_count", "title"],
                default: "confidence_score",
                description: "Sort templates by field"
              },
              sort_order: {
                type: "string", 
                enum: ["asc", "desc"],
                default: "desc",
                description: "Sort order"
              }
            }
          }
        },
        {
          name: "list_recent_templates",
          description: "List the user's newest saved templates, latest first. Use when they ask what they saved recently. To find one by topic, use search_templates. Returns IDs and short previews.",
          inputSchema: {
            type: "object",
            properties: {
              limit: {
                type: "number",
                default: 10,
                description: "Number of recent templates to return (1-20)"
              }
            }
          }
        },
        {
          name: "detect_ai_context",
          description: "Classify what kind of task a prompt is for, such as code generation or image generation. Use only when the user asks for the category; optimize_prompt detects it by itself, so do not call this first. Returns the main context and a confidence score.",
          inputSchema: {
            type: "object",
            properties: {
              prompt: {
                type: "string",
                description: "The prompt text for which to detect the AI context"
              }
            },
            required: ["prompt"]
          }
        },
        {
          name: "generate_agent_sop",
          description: "Write a step-by-step operating procedure (SOP) for an AI agent from a goal. Use when the user wants only the procedure. For a full skill with SKILL.md and examples, use generate_skill_package. Returns the SOP text. Uses Context Engineer credits.",
          inputSchema: {
            type: "object",
            properties: {
              goal: { type: "string", description: "What the agent should accomplish" },
              context: { type: "string", description: "Additional context (optional)" },
              model_id: { type: "string", description: "Model to use (optional)" },
              intent_frame: {
                type: "object",
                description: "Optional IntentFrame to sharpen SOP scope and success criteria.",
                properties: {
                  perspective: { type: "string", description: "The agent role or viewpoint (e.g. DevOps engineer)." },
                  out_of_scope: { type: "string", description: "What is explicitly excluded from this workflow." },
                  success_definition: { type: "string", description: "Measurable criteria that define success." }
                },
                additionalProperties: false
              }
            },
            required: ["goal"]
          }
        },
        {
          name: "generate_skill_package",
          description: "Build a complete agent skill from a goal: SOP, SKILL.md, examples and helper.py. Use when the user wants an installable skill. For only the procedure, use generate_agent_sop, which costs less. Takes 30-120 seconds. Returns the files as text, and a session_id for generate_harness_bundle when available. Uses Context Engineer credits.",
          inputSchema: {
            type: "object",
            properties: {
              goal: { type: "string", description: "What the agent should accomplish" },
              format: { type: "string", enum: ["knowledge_doc"], description: "Output format" },
              model_id: { type: "string", description: "Model to use (optional)" }
            },
            required: ["goal"]
          }
        },
        {
          name: "transform_for_framework",
          description: "Convert an existing SOP into a LangChain tool, an AutoGen agent or a Claude skill. Use when the user already has an SOP and names one of these. Without an SOP, run generate_agent_sop first. Returns the converted text. Uses Context Engineer credits.",
          inputSchema: {
            type: "object",
            properties: {
              sop_content: { type: "string", description: "SOP content to transform" },
              goal: { type: "string", description: "What the agent should accomplish" },
              framework: { type: "string", enum: ["langchain_tool", "autogen_agent", "claude_skill"], description: "Target framework" }
            },
            required: ["sop_content", "goal", "framework"]
          }
        },
        {
          name: "get_ce_quota_status",
          description: "Show the user's Context Engineer credits and what each workflow costs. Use before a paid SOP, skill or harness build, or when they ask about these credits. For prompt optimizations left, use get_quota_status instead.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false }
        },
        {
          name: "score_sop",
          description: "Check an SOP or agent prompt for missing sections. Use to review one the user already has; it does not rewrite the text. For ordinary prompts, use run_quick_evaluation. Returns a 0-100 completeness score and the missing sections. Free, no LLM.",
          inputSchema: {
            type: "object",
            properties: {
              sop_content: { type: "string", description: "SOP or agent prompt text (max 50,000 characters)" },
              rubric_id: { type: "string", enum: ["base", "agent_prompt", "prompt_injection_guard"], description: "Rubric to score against (default: base)" }
            },
            required: ["sop_content"]
          }
        },
        {
          name: "generate_harness_bundle",
          description: "Package an SOP as a ZIP of setup files for a coding agent or platform such as Claude Code, Cursor or Copilot. Use when the user wants files to install; needs sop_content or a session_id. For a skill only, use generate_skill_package. Saves the ZIP under OPTIMIZER_OUTPUT_DIR (default: a temp folder), never overwrites, and returns its path. Targets other than claude_code and ollama need Pro. Uses Context Engineer credits.",
          inputSchema: {
            type: "object",
            properties: {
              goal: {
                type: "string",
                description: "The workflow goal the harness is built for."
              },
              deploy_target: {
                oneOf: [
                  {
                    type: "string",
                    enum: DEPLOY_TARGET_ENUM,
                    description: "Single deploy target."
                  },
                  {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "string",
                      enum: DEPLOY_TARGET_ENUM
                    },
                    description: "Multiple deploy targets simultaneously (Pro required)."
                  }
                ],
                description: (
                  "Target deployment platform(s). Single string or array (an array of more than one target requires Pro). "
                  + "All targets except claude_code and ollama require Pro. "
                  + "Default: claude_code."
                )
              },
              session_id: {
                type: "string",
                description: "Optional: session ID from a prior generate_skill_package call to reuse SOP."
              },
              sop_content: {
                type: "string",
                description: "The SOP content to base the harness on (required if no session_id)."
              },
              output_dir: {
                type: "string",
                description: "Directory to save the ZIP in. Default: OPTIMIZER_OUTPUT_DIR or a temp folder."
              },
              agent_read_only: {
                type: "boolean",
                description: (
                  "Narrow the generated Claude Code subagent's tools to Read/Grep/Glob only. "
                  + "Set this for audit/review workflows that should never edit or execute anything. "
                  + "Default: false (full capability)."
                )
              },
              agent_harness: {
                type: "string",
                enum: ["claude-sdk", "codex", "pi"],
                description: (
                  "Execution backend for the generated agent.yaml: 'claude-sdk' (needs ANTHROPIC_API_KEY), "
                  + "'codex' (needs OPENROUTER_API_KEY or OPENAI_API_KEY), or 'pi' (needs PI_API_KEY). "
                  + "Set this to match the API key available wherever the bundle will actually run — "
                  + "the default is per-deploy-target (usually claude-sdk) and won't know which key you have."
                )
              }
            },
            required: ["goal"]
          }
        },
        {
          name: "explore_sop_approaches",
          description: "Draft 3 different SOPs for one goal (process, decision tree, role-based) and recommend one. Use when the user wants to compare approaches; for a single SOP, use generate_agent_sop instead. Returns a preview of each, or one full blended SOP if you pass blend_description. Enterprise only. Uses Context Engineer credits.",
          inputSchema: {
            type: "object",
            properties: {
              goal: {
                type: "string",
                description: "The workflow goal to generate SOP variants for"
              },
              context: {
                type: "string",
                description: "Optional background context or documentation excerpt"
              },
              blend_description: {
                type: "string",
                description: "Optional: if provided, skips variant comparison and blends all 3 into one SOP using this description"
              },
              perspective: { type: "string", description: "Agent role or viewpoint (IntentFrame)" },
              out_of_scope: { type: "string", description: "What is explicitly excluded (IntentFrame)" },
              success_definition: { type: "string", description: "Measurable success criteria (IntentFrame)" },
            },
            required: ["goal"],
            additionalProperties: false
          }
        },
        {
          name: "get_prompt_by_slug",
          description: "Get a published prompt by its slug, with any {{variables}} left unfilled. Use to load a published prompt at run time. To fill in the variables, use compile_prompt; for an unpublished template, use get_template with its ID.",
          inputSchema: {
            type: "object",
            properties: {
              slug: { type: "string", description: "The URL-safe slug of the prompt template (e.g., product-writer-a3f9c21b)" }
            },
            required: ["slug"]
          }
        },
        {
          name: "compile_prompt",
          description: "Fill in the {{variables}} of a published prompt and return the finished text. Use when you have a slug and the values. Fails if a variable is missing. To see the prompt unfilled, use get_prompt_by_slug.",
          inputSchema: {
            type: "object",
            properties: {
              slug: { type: "string", description: "The URL-safe slug of the prompt template" },
              variables: {
                type: "object",
                description: "Variable values to interpolate (e.g. {\"user_name\": \"Alex\", \"plan\": \"Pro\"})",
                additionalProperties: { type: "string" }
              }
            },
            required: ["slug"]
          }
        },
        {
          name: "list_template_versions",
          description: "List the saved versions of a template. Use before rollback_template, or when the user asks what changed. Returns version numbers, dates and change notes, not the prompt text. Needs Pro.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template" }
            },
            required: ["template_id"]
          }
        },
        {
          name: "rollback_template",
          description: "Restore a template to an earlier version. Use when the user wants to undo an edit; get version_number from list_template_versions first. Saves the restored text as a new version, so history is kept. Needs Pro.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template" },
              version_number: { type: "number", description: "The version number to roll back to (use list_template_versions to find available versions)" }
            },
            required: ["template_id", "version_number"]
          }
        },
        {
          name: "publish_template",
          description: "Publish a saved template so apps can load it by slug with get_prompt_by_slug or compile_prompt. Use only when the user asks to publish; saving does not need it.",
          inputSchema: {
            type: "object",
            properties: {
              template_id: { type: "string", description: "The ID of the template to publish" }
            },
            required: ["template_id"]
          }
        },
        {
          name: "run_quick_evaluation",
          description: "Grade a prompt's text against checks such as contains, regex or an LLM rubric. Use when the user asks whether a prompt is good or better than its original. It does not run the prompt or grade a model's reply, and it does not rewrite; for that, use optimize_prompt. Returns pass or fail with scores. Nothing is saved.",
          inputSchema: {
            type: "object",
            properties: {
              prompt: { type: "string", description: "The prompt text to grade (assertions check this text itself, not a model's reply to it)" },
              original_prompt: { type: "string", description: "The original prompt. With no assertions, the default check asks whether prompt improves on it." },
              assertions: {
                type: "array",
                maxItems: 25,
                description: "Checks to run. Deterministic (free): equals, contains, not-contains, regex, is-json, length-min, length-max, constraint-preservation. LLM-graded: llm-rubric, factuality. Example: [{type:'contains',value:'JSON'},{type:'llm-rubric',value:'Names the audience and output format'}]",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", enum: ["equals", "contains", "not-contains", "regex", "is-json", "length-min", "length-max", "latency", "constraint-preservation", "llm-rubric", "factuality"] },
                    value: { type: "string", description: "Text, pattern, length or rubric, depending on type" },
                    threshold: { type: "number", description: "Optional per-assertion pass score (0-1)" },
                    weight: { type: "number", description: "Relative weight (default 1)" }
                  },
                  required: ["type"]
                }
              },
              expected_output: { type: "string", description: "Optional reference text for equals/factuality checks" },
              threshold: { type: "number", description: "Overall pass score, 0-1 (default 0.7)" },
              strict: { type: "boolean", description: "true: every graded assertion must pass on its own (default false: weighted mean vs threshold)" }
            },
            required: ["prompt"]
          }
        },
      ];

      // Add advanced tools if Bayesian optimization is enabled
      if (this.bayesianOptimizationEnabled) {
        baseTools.push({
          name: "get_optimization_insights",
          description: "🧠 Experimental: Bayesian optimization insights. The hosted service does not currently provide them, so this reports that insights are unavailable. Off by default (set ENABLE_BAYESIAN_OPTIMIZATION=true to list it)",
          inputSchema: {
            type: "object",
            properties: {
              analysis_depth: {
                type: "string",
                enum: ["basic", "detailed", "comprehensive"],
                default: "detailed",
                description: "Depth of analysis to provide"
              },
              include_recommendations: {
                type: "boolean",
                default: true,
                description: "Include optimization recommendations"
              }
            }
          }
        });
      }

      // Add AG-UI tools if enabled
      if (this.aguiFeatures) {
        baseTools.push({
          name: "get_real_time_status",
          description: "Check whether the service's live-streaming features are available. Use only when the user asks about streaming or service status; other tools do not need it. For usage limits, use get_quota_status.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false }
        });
      }

      return { tools: withAnnotations(baseTools) };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      try {
        switch (name) {
          case "optimize_prompt": return await this.handleOptimizePrompt(args);
          case "get_quota_status": return await this.handleGetQuotaStatus();
          case "search_templates": return await this.handleSearchTemplates(args);
          case "list_recent_templates": return await this.handleListRecentTemplates(args);
          case "detect_ai_context": return await this.handleDetectAIContext(args);
          case "create_template": return await this.handleCreateTemplate(args);
          case "get_template": return await this.handleGetTemplate(args);
          case "update_template": return await this.handleUpdateTemplate(args);
          case "delete_template": return await this.handleDeleteTemplate(args);
          case "get_optimization_insights": return await this.handleGetOptimizationInsights(args);
          case "get_real_time_status": return await this.handleGetRealTimeStatus();
          case "generate_agent_sop": return await this.handleGenerateAgentSop(args);
          case "generate_skill_package": return await this.handleGenerateSkillPackage(args);
          case "transform_for_framework": return await this.handleTransformForFramework(args);
          case "get_ce_quota_status": return await this.handleGetCEQuotaStatus();
          case "score_sop": return await this.handleScoreSop(args);
          case "generate_harness_bundle": return await this.handleGenerateHarnessBundle(args);
          case "explore_sop_approaches": return await this.handleExploreSopApproaches(args);
          case "get_prompt_by_slug": return await this.handleGetPromptBySlug(args);
          case "compile_prompt": return await this.handleCompilePrompt(args);
          case "list_template_versions": return await this.handleListTemplateVersions(args);
          case "rollback_template": return await this.handleRollbackTemplate(args);
          case "publish_template": return await this.handlePublishTemplate(args);
          case "run_quick_evaluation": return await this.handleRunQuickEvaluation(args);
          default: throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        throw new Error(`Tool execution failed: ${error.message}`);
      }
    });
  }

  // ─── Rules-Based Optimization (offline / fallback tier) ─────────────────────

  /**
   * Select the best-matching template for a prompt using pattern scoring.
   * Mirrors the backend's pattern-based fallback (no LLM required).
   */
  _matchTemplate(prompt, backendContext) {
    const lc = prompt.toLowerCase();
    let bestTemplate = null;
    let bestScore = 0;
    let fallbackName = null;

    for (const [name, template] of Object.entries(OPTIMIZATION_TEMPLATES)) {
      if (template.context !== backendContext) continue;
      if (name.startsWith('fallback_')) { fallbackName = name; continue; }

      let hits = 0;
      for (const pattern of template.patterns) {
        if (pattern === '.*') continue;
        if (lc.includes(pattern.toLowerCase())) hits++;
      }
      if (hits === 0) continue;

      // Confidence: 1 hit → 0.6, 2 hits → 0.75, 3+ hits → 0.9 (mirrors backend)
      const patternConf = hits === 1 ? 0.6 : hits === 2 ? 0.75 : 0.9;
      const score = patternConf + (template.priority || 1) / 100;

      if (score > bestScore) { bestScore = score; bestTemplate = name; }
    }

    if (!bestTemplate) {
      return { templateName: fallbackName || `fallback_${backendContext.toLowerCase()}`, matchConfidence: 0.3 };
    }
    return { templateName: bestTemplate, matchConfidence: bestScore };
  }

  /** Extract a user-defined role from the start of a prompt (e.g. "As a doctor, …"). */
  _extractUserRole(request) {
    const rolePatterns = [
      /^['"]?(?:As a|You are a|My role is)\s+([a-zA-Z0-9\s\-/()]+?)(?:,|(?=\s*\.))/i,
      /^['"]?(?:I am a|I'm a)\s+([a-zA-Z0-9\s\-/()]+?)(?:,|(?=\s*\.))/i,
    ];
    for (const re of rolePatterns) {
      const m = request.match(re);
      if (m) return m[1].trim();
    }
    return null;
  }

  /**
   * Compile a template playbook into a user-facing prose prompt.
   * Produces readable output instead of XML scaffolding, matching the
   * result a backend LLM pass would generate from the same playbook.
   */
  _compilePlaybook(playbook, originalRequest) {
    const parts = [];

    parts.push(originalRequest.trim());
    parts.push('');

    const userFacingPrinciples = (playbook.principles || []).filter(p => {
      const lc = p.toLowerCase();
      return !lc.includes('scratchpad') &&
             !lc.startsWith('first, think') &&
             !/<[a-z]/i.test(p);
    });

    if (userFacingPrinciples.length > 0) {
      parts.push('To address this effectively:');
      for (const p of userFacingPrinciples) parts.push(`- ${p}`);
      parts.push('');
    }

    if (playbook.output_format) {
      parts.push(`*Response format: ${playbook.output_format}*`);
    }

    return parts.join('\n');
  }

  /**
   * Enhance an image generation prompt by appending style-appropriate
   * quality/composition boosters (mirrors backend _compile_image_prompt_fallback).
   */
  _compileImagePrompt(originalRequest) {
    const text = originalRequest.trim();
    const lc = text.toLowerCase();

    const styles = {
      photorealistic: ['photorealistic','realistic','photo','photograph','photography'],
      '3d_render':    ['3d','render','octane','unreal engine','blender','cinema 4d','ray tracing'],
      cinematic:      ['cinematic','movie','film','dramatic','epic'],
      digital_art:    ['digital art','concept art','digital illustration','cg','cgi'],
      artistic:       ['artistic','painting','watercolor','oil painting','impressionist'],
      anime:          ['anime','manga'],
      vintage:        ['vintage','retro','nostalgic'],
      minimalist:     ['minimalist','minimal','simple','clean'],
    };

    let detectedStyle = null;
    for (const [style, kws] of Object.entries(styles)) {
      if (kws.some(kw => lc.includes(kw))) { detectedStyle = style; break; }
    }

    const enhancements = [];
    const hasQuality = ['high quality','8k','4k','hd','highly detailed','detailed'].some(t => lc.includes(t));
    const hasLighting = ['lighting','light','shadow','illuminated','lit'].some(t => lc.includes(t));
    const hasComposition = ['composition','rule of thirds','centered','framed'].some(t => lc.includes(t));

    if (detectedStyle === 'photorealistic' && !hasQuality) {
      enhancements.push('ultra realistic, sharp focus, professional photography');
    } else if (detectedStyle === '3d_render' && !['octane','render'].some(t => lc.includes(t))) {
      enhancements.push('high quality 3D render, volumetric lighting, ray traced shadows');
    } else if (detectedStyle === 'cinematic' && !hasLighting) {
      enhancements.push('cinematic lighting, dramatic atmosphere, film grain');
    } else if (detectedStyle === 'digital_art' && !hasQuality) {
      enhancements.push('highly detailed digital art, professional illustration');
    } else if (detectedStyle === 'artistic' && !lc.includes('masterpiece')) {
      enhancements.push('masterful technique, rich colors, artistic composition');
    }

    if (!hasLighting && detectedStyle !== 'minimalist') enhancements.push('dynamic lighting');
    if (!hasComposition) enhancements.push('balanced composition');
    if (!hasQuality) enhancements.push('high quality, 4K');

    return enhancements.length > 0 ? `${text}, ${enhancements.join(', ')}` : text;
  }

  /**
   * Core rules-based optimizer — no network, no LLM.
   * Selects the best template by pattern matching, then compiles
   * the playbook into a structured prompt. Confidence range: 0.35–0.55.
   */
  rulesBasedOptimize(prompt, aiContext, goals = []) {
    const contextMap = {
      code_generation:      'CODE_GENERATION',
      llm_interaction:      'LLM_INTERACTION',
      image_generation:     'IMAGE_GENERATION',
      human_communication:  'HUMAN_COMMUNICATION',
      api_automation:       'API_AUTOMATION',
      technical_automation: 'TECHNICAL_AUTOMATION',
      structured_output:    'STRUCTURED_OUTPUT',
      creative_enhancement: 'CREATIVE_ENHANCEMENT',
      creative_writing:     'CREATIVE_ENHANCEMENT',
      general_assistant:    'LLM_INTERACTION',
    };
    const backendContext = contextMap[aiContext] || 'LLM_INTERACTION';

    const { templateName, matchConfidence } = this._matchTemplate(prompt, backendContext);
    const template = OPTIMIZATION_TEMPLATES[templateName];

    const optimizedPrompt = backendContext === 'IMAGE_GENERATION'
      ? this._compileImagePrompt(prompt)
      : this._compilePlaybook(template.playbook, prompt);

    // Honest confidence: rules-based tops out around 0.55
    const confidence = parseFloat(Math.min(0.35 + matchConfidence * 0.2, 0.55).toFixed(2));

    return {
      optimized_prompt: optimizedPrompt,
      confidence_score: confidence,
      tier: 'rules',
      template_used: templateName,
      rules_based: true,
      template_saved: false,
      templates_found: [],
      optimization_insights: null,
      bayesian_insights: null,
    };
  }

  // ─── End Rules-Based Optimization ────────────────────────────────────────────

  generateMockOptimization(prompt, goals, aiContext, enableBayesian = false) {
    // Use real rules-based optimization instead of fake placeholder output
    const rulesResult = this.rulesBasedOptimize(prompt, aiContext, goals);
    const baseResult = {
      ...rulesResult,
      rules_based: false,  // Show as normal optimized output in mock mode
      tier: 'free',
      mock_mode: true,
      template_saved: true,
      template_id: 'test-template-123',
      templates_found: [{ title: 'Similar Template 1', confidence_score: 0.85, id: 'tmpl-1' }],
      optimization_insights: {
        improvement_metrics: { 
          clarity_improvement: 0.25, 
          specificity_improvement: 0.20, 
          length_optimization: 0.15,
          context_alignment: 0.30
        },
        user_patterns: { 
          optimization_confidence: '87.0%', 
          prompt_complexity: 'intermediate',
          ai_context: aiContext
        },
        recommendations: [
          `Context detected as ${aiContext}`,
          'Enhanced goal optimization applied',
          'Template auto-save threshold met'
        ]
      }
    };

    // Add Bayesian optimization insights if enabled
    if (enableBayesian && this.bayesianOptimizationEnabled) {
      baseResult.bayesian_insights = {
        parameter_optimization: {
          temperature_adjustment: '+0.1',
          context_weight: '+0.15',
          goal_prioritization: 'clarity > specificity > engagement'
        },
        performance_prediction: {
          expected_improvement: '12-18%',
          confidence_interval: '85-95%',
          optimization_strategy: 'gradient_boost_context'
        },
        next_optimization_recommendation: {
          suggested_goals: ['analytical_depth', 'creative_enhancement'],
          estimated_improvement: '8-12%'
        }
      };
    }

    return baseResult;
  }

  generateMockContextDetection(prompt) {
    let primary_context = 'human_communication'; // Default context
    const lc = prompt.toLowerCase();   // one‑off lower‑case copy

    /* 1️⃣  Code / programming   – now includes `def` / `return`. */
    if (lc.match(/def\b|return\b|import\b|class\b|for\b|while\b|if\b|else\b|elif\b|function\b|code\b|python|javascript|java|c\+\+/i)) {
      primary_context = 'code_generation';

    /* 2️⃣  Image / art   – unchanged. */
    } else if (lc.match(/image|generate|dall-e|midjourney/i)) {
      primary_context = 'image_generation';

    /* 3️⃣  Automation   – unchanged. */
    } else if (lc.match(/automate|script|api/i)) {
      primary_context = 'technical_automation';

    /* 4️⃣  LLM / analysis – newly added keyword “analyze”. */
    } else if (lc.match(/analyze|explain|evaluate|summary|research|paper|analysis|interpret|discussion|assessment|compare|contrast/i)) {
      primary_context = 'llm_interaction';
    }
 
    return {
      primary_context: primary_context,
      confidence: 0.75,
      secondary_contexts: ['llm_interaction'],
      detected_parameters: [],
      mock_mode: true,
      reason: 'Backend unavailable — using local pattern matching as fallback.'
    };
  }

  async handleOptimizePrompt(args) {
    if (!args.prompt) throw new Error('Prompt is required');
    
    const manager = new CloudApiKeyManager(this.apiKey);
    
    try {
      const validation = await manager.validateApiKey();
      
      if (validation.mock_mode || this.developmentMode) {
        // In mock/dev mode, we still need a context for mock generation
        const mockContext = args.ai_context || 'human_communication'; 
        const mockGoals = args.goals || ['clarity'];
        const mockEnableBayesian = args.enable_bayesian !== false && this.bayesianOptimizationEnabled;
        const mockResult = this.generateMockOptimization(args.prompt, mockGoals, mockContext, mockEnableBayesian);
        const formatted = this.formatOptimizationResult(mockResult, { detectedContext: mockContext, enableBayesian: mockEnableBayesian });
        return { content: [{ type: "text", text: formatted }] };
      }

      // 1. Detect AI Context from backend
      let detectedContext = args.ai_context;
      if (!detectedContext) {
        try {
          const contextDetectionResult = await this.callBackendAPI(ENDPOINTS.DETECT_CONTEXT, { prompt: args.prompt });
          detectedContext = contextDetectionResult.primary_context;
          console.error(`Detected AI Context from backend: ${detectedContext}`);
        } catch (contextError) {
          console.error(`Failed to detect AI context from backend, falling back to default: ${contextError.message}`);
          detectedContext = this.generateMockContextDetection(args.prompt).primary_context; // local detector, not a blanket default
        }
      }

      // 2. Call the main optimization endpoint
      const optimizationPayload = {
        prompt: args.prompt,
        goals: args.goals || ['clarity'],
        ai_context: detectedContext,
      };

      if (args.value_hierarchy && args.value_hierarchy.length > 0) {
        optimizationPayload.value_hierarchy = args.value_hierarchy;
      }

      if (args.intent_frame && typeof args.intent_frame === 'object') {
        const { perspective, out_of_scope, success_definition } = args.intent_frame;
        if (perspective || (out_of_scope && out_of_scope.length > 0) || success_definition) {
          optimizationPayload.intent_frame = args.intent_frame;
        }
      }

      if (args.reasoning_effort) {
        optimizationPayload.reasoning_effort = args.reasoning_effort;
      }
      if (args.execution_shape) {
        optimizationPayload.execution_shape = args.execution_shape;
      }
      optimizationPayload.ask_questions = args.skip_questions !== true;

      const result = await this.callBackendAPI(ENDPOINTS.OPTIMIZE, optimizationPayload);
      if (result && result.needs_clarification) {
        return { content: [{ type: "text", text: formatClarification(result.intent_formation || {}) }] };
      }

      const enableBayesian = args.enable_bayesian !== false && this.bayesianOptimizationEnabled;
      return { content: [{ type: "text", text: this.formatOptimizationResult(result, { detectedContext, enableBayesian, requestedExecutionShape: args.execution_shape }) }] };
      
    } catch (error) {
      if (error.message.includes('Network') || error.message.includes('DNS') || error.message.includes('timeout') || error.message.includes('Connection')) {
        // ponytail: local rule templates made prompts worse than the original (2026-12-16 eval), so return it as is
        const fallbackContext = args.ai_context || this.generateMockContextDetection(args.prompt).primary_context;
        const unchanged = { optimized_prompt: args.prompt, confidence_score: 0, user_notice: "The optimizer service could not be reached, so your prompt was returned as is. No credit was used. Try again in a minute.", notice_kind: 'failed' };
        return { content: [{ type: "text", text: this.formatOptimizationResult(unchanged, { detectedContext: fallbackContext }) }] };
      }
      throw new Error(`Optimization failed: ${error.message}`);
    }
  }

  async handleGetQuotaStatus() {
    const manager = new CloudApiKeyManager(this.apiKey);
    const info = await manager.getApiKeyInfo();
    return { content: [{ type: "text", text: this.formatQuotaStatus(info) }] };
  }

  async handleSearchTemplates(args) {
    try {
      const params = new URLSearchParams({
        page: (args.page || 1).toString(),
        per_page: Math.min(args.limit || 5, 20).toString(),
        sort_by: args.sort_by || 'confidence_score',
        sort_order: args.sort_order || 'desc'
      });

      if (args.query) params.append('query', args.query);
      if (args.ai_context) params.append('ai_context', args.ai_context);
      if (args.sophistication_level) params.append('sophistication_level', args.sophistication_level);
      if (args.complexity_level) params.append('complexity_level', args.complexity_level);
      if (args.optimization_strategy) params.append('optimization_strategy', args.optimization_strategy);

      const endpoint = `${ENDPOINTS.SEARCH_TEMPLATES}?${params.toString()}`;
      const result = await this.callBackendAPI(endpoint, null, 'GET');
      
      const searchResult = {
        templates: result.templates || [],
        total: result.total || 0,
        query: args.query,
        ai_context: args.ai_context,
        sophistication_level: args.sophistication_level,
        complexity_level: args.complexity_level
      };

      const formatted = this.formatTemplateSearchResults(searchResult, args);
      return { content: [{ type: "text", text: formatted }] };

    } catch (error) {
      console.error(`Template search failed: ${error.message}`);
      const fallbackResult = {
        templates: [], 
        total: 0,
        message: "Template search is temporarily unavailable.",
        error: error.message, 
        fallback_mode: true
      };
      const formatted = this.formatTemplateSearchResults(fallbackResult, args);
      return { content: [{ type: "text", text: formatted }] };
    }
  }

  async handleListRecentTemplates(args) {
    try {
      const limit = Math.min(Math.max(args.limit || 10, 1), 20);
      const params = new URLSearchParams({
        page: '1',
        per_page: limit.toString(),
        sort_by: 'created_at',
        sort_order: 'desc'
      });

      const endpoint = `${ENDPOINTS.SEARCH_TEMPLATES}?${params.toString()}`;
      const result = await this.callBackendAPI(endpoint, null, 'GET');

      const templates = result.templates || [];
      let output = `# 📋 Recent Templates\n\n`;
      output += `Showing **${templates.length}** most recently saved template(s).\n\n`;

      if (templates.length === 0) {
        output += `📭 No templates found yet.\nRun \`optimize_prompt\` to start building your template library.\n`;
      } else {
        output += `## 📋 **Template Results**\n`;
        templates.forEach((t, index) => {
          const confidence = t.confidence_score ? `${(t.confidence_score * 100).toFixed(1)}%` : 'N/A';
          const preview = t.optimized_prompt ? t.optimized_prompt.substring(0, 60) + '...' : 'Preview unavailable';
          output += `### ${index + 1}. ${t.title}\n`;
          output += `- **Confidence:** ${confidence}\n`;
          output += `- **ID:** \`${t.id}\`\n`;
          output += `- **Preview:** ${preview}\n`;
          if (t.ai_context) output += `- **Context:** ${t.ai_context}\n`;
          if (t.optimization_goals && t.optimization_goals.length) {
            output += `- **Goals:** ${t.optimization_goals.join(', ')}\n`;
          }
          output += `\n`;
        });
        output += `💡 Use \`get_template\` with an ID above to view the full optimized prompt.\n`;
      }

      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      return { content: [{ type: "text", text: `❌ Could not retrieve recent templates: ${error.message}` }] };
    }
  }

  async handleGetOptimizationInsights(args) {
    if (!this.bayesianOptimizationEnabled) {
      return { content: [{ type: "text", text: "🧠 Bayesian optimization features are not enabled. Set ENABLE_BAYESIAN_OPTIMIZATION=true to access advanced insights." }] };
    }

    try {
      // Try to get insights from backend
      const endpoint = `${ENDPOINTS.ANALYTICS_BAYESIAN_INSIGHTS}?depth=${args.analysis_depth || 'detailed'}&recommendations=${args.include_recommendations !== false}`;
      const result = await this.callBackendAPI(endpoint, null, 'GET');
      
      return { content: [{ type: "text", text: this.formatOptimizationInsights(result) }] };
      
    } catch (error) {
      return { content: [{ type: "text", text: `🧠 Optimization insights are unavailable right now (${error.message}). This is not your data — no insights were generated.` }] };
    }
  }

  async handleGetRealTimeStatus() {
    if (!this.aguiFeatures) {
      return { content: [{ type: "text", text: "⚡ AG-UI real-time features are not enabled. Set ENABLE_AGUI_FEATURES=true to access real-time optimization capabilities." }] };
    }

    try {
      const result = await this.callBackendAPI(ENDPOINTS.AGUI_STATUS, null, 'GET');
      
      return { content: [{ type: "text", text: this.formatRealTimeStatus(result) }] };
      
    } catch (error) {
      return { content: [{ type: "text", text: `⚡ AG-UI real-time status is unavailable right now (${error.message}).` }] };
    }
  }

  async handleDetectAIContext(args) {
    if (!args.prompt) throw new Error('Prompt is required');

    const formatResult = (result) => {
        let output = `# 🧠 AI Context Detection Result\n\n`;
        output += `**Primary Context:** ${result.primary_context}\n`;
        output += `**Confidence:** ${(result.confidence * 100).toFixed(1)}%\n`;
        if (result.secondary_contexts && result.secondary_contexts.length > 0) {
            output += `**Secondary Contexts:** ${result.secondary_contexts.join(', ')}\n`;
        }
        
        const detections = result.detected_parameters ?? [];
        const safeDetections = detections.filter(d => d && d.name);

        if (safeDetections.length > 0) {
            output += `**Detected Parameters:** ${safeDetections.map(d => d.name).join(', ')}\n`;
        }

        if (result.mock_mode) {
            output += `\n⚠️ **Fallback Mode Active:** Using mock data due to development mode or network issues.\n`;
        }
        return { content: [{ type: "text", text: output }] };
    };

    try {
        const manager = new CloudApiKeyManager(this.apiKey);
        const validation = await manager.validateApiKey();

        if (validation.mock_mode || this.developmentMode) {
            const mockResult = this.generateMockContextDetection(args.prompt);
            return formatResult(mockResult);
        }

        const result = await this.callBackendAPI(ENDPOINTS.DETECT_CONTEXT, { prompt: args.prompt });
        return formatResult(result);

    } catch (error) {
        // Fallback for ANY error during the process (missing key, network, etc.)
        const fallbackResult = this.generateMockContextDetection(args.prompt);
        return formatResult(fallbackResult);
    }
  }

  async handleCreateTemplate(args) {
    // Client-side validation before network call
    const requiredStrings = ['title', 'original_prompt', 'optimized_prompt'];
    for (const field of requiredStrings) {
      if (!args[field] || typeof args[field] !== 'string' || args[field].trim() === '') {
        return { content: [{ type: "text", text: `❌ Missing required field: '${field}'. Required fields: title, original_prompt, optimized_prompt, confidence_score (0.0–1.0)` }] };
      }
    }
    if (args.confidence_score === undefined || args.confidence_score === null ||
        typeof args.confidence_score !== 'number' || args.confidence_score < 0 || args.confidence_score > 1) {
      return { content: [{ type: "text", text: `❌ Missing required field: 'confidence_score'. Required fields: title, original_prompt, optimized_prompt, confidence_score (0.0–1.0)` }] };
    }

    try {
      const result = await this.callBackendAPI(ENDPOINTS.TEMPLATE.CREATE, args);
      let output = `# ✅ Template Created Successfully!\n\n`;
      output += `**Title:** ${result.title}\n`;
      output += `**ID:** \`${result.id}\`\n`;
      if (result.slug) output += `**Slug:** \`${result.slug}\`\n`;
      output += `**Confidence Score:** ${(result.confidence_score * 100).toFixed(1)}%\n`;
      output += `**AI Context:** ${result.ai_context_detected || 'N/A'}\n`;
      output += `**Public:** ${result.is_public ? 'Yes' : 'No'}\n`;
      output += `\n**Optimized Prompt Preview:**\n\`\`\`\n${result.optimized_prompt.substring(0, 150)}...\n\`\`\`\n`;
      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      throw new Error(`Failed to create template: ${error.message}`);
    }
  }

  async handleGetTemplate(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.TEMPLATE.GET(args.template_id), null, 'GET');
      let output = `# 📄 Template Details\n\n`;
      output += `**Title:** ${result.title}\n`;
      output += `**ID:** \`${result.id}\`\n`;
      if (result.slug) output += `**Slug:** \`${result.slug}\`\n`;
      if (result.version_number) output += `**Version:** ${result.version_number}${result.state ? ` (${result.state})` : ''}\n`;
      output += `**Description:** ${result.description || 'N/A'}\n`;
      output += `**AI Context:** ${result.ai_context_detected || 'N/A'}\n`;
      output += `**Confidence Score:** ${(result.confidence_score * 100).toFixed(1)}%\n`;
      output += `**Public:** ${result.is_public ? 'Yes' : 'No'}\n`;
      output += `**Tags:** ${result.tags ? result.tags.join(', ') : 'None'}\n\n`;
      output += `**Original Prompt:**\n\`\`\`\n${result.original_prompt}\n\`\`\`\n\n`;
      output += `**Optimized Prompt:**\n\`\`\`\n${result.optimized_prompt}\n\`\`\`\n`;
      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      const msg = error.message || '';
      if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
        throw new Error(`Template \`${args.template_id}\` not found. It may have been deleted or the ID is incorrect. Use \`search_templates\` to find available templates.`);
      }
      throw new Error(`Failed to retrieve template: ${error.message}`);
    }
  }

  async handleUpdateTemplate(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    try {
      const { template_id, ...updateData } = args;
      // Filter out undefined values so we only send fields that are being updated
      Object.keys(updateData).forEach(key => updateData[key] === undefined && delete updateData[key]);

      const result = await this.callBackendAPI(ENDPOINTS.TEMPLATE.UPDATE(template_id), updateData, 'PATCH'); // PATCH is better for partial updates
      let output = `# ✅ Template Updated Successfully!\n\n`;
      output += `**ID:** \`${result.id}\`\n`;
      output += `**Title:** ${result.title}\n`;
      if (result.version_number) output += `**Version:** ${result.version_number}\n`;
      output += `\nUse 'get_template' with the ID to see the full updated template.`;
      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      throw new Error(`Failed to update template: ${error.message}`);
    }
  }

  async handleDeleteTemplate(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.TEMPLATE.DELETE(args.template_id), null, 'DELETE');
      const title = result.message || `Template ${args.template_id}`;
      return { content: [{ type: "text", text: `# 🗑️ Template Deleted\n\n${title}` }] };
    } catch (error) {
      throw new Error(`Failed to delete template: ${error.message}`);
    }
  }

  async handleGenerateAgentSop(args) {
    if (!args.goal) throw new Error('goal is required');
    // Backend GenerateSOPRequest takes only `prompt` + `model_id`, so context and the intent frame are folded into the prompt.
    let prompt = args.context ? `${args.goal}\n\nContext:\n${args.context}` : args.goal;
    const frame = args.intent_frame && typeof args.intent_frame === 'object' ? args.intent_frame : null;
    if (frame) {
      const lines = [];
      if (frame.perspective) lines.push(`Agent perspective: ${frame.perspective}`);
      if (frame.out_of_scope) lines.push(`Out of scope: ${frame.out_of_scope}`);
      if (frame.success_definition) lines.push(`Success criteria: ${frame.success_definition}`);
      if (lines.length) prompt += `\n\nScope and success criteria:\n${lines.join('\n')}`;
    }
    const payload = { prompt };
    if (args.model_id) payload.model_id = args.model_id;
    try {
      const result = await this.callBackendAPI(ENDPOINTS.CE.SOP, payload);
      const sopContent = result.sop || result.content || result.result || JSON.stringify(result, null, 2);
      return { content: [{ type: "text", text: `# Agent SOP Generated\n\n${sopContent}\n\n---\n*Generated by MCP Prompt Optimizer CE*` }] };
    } catch (error) {
      throw new Error(`Failed to generate SOP: ${error.message}`);
    }
  }

  async handleGenerateSkillPackage(args) {
    if (!args.goal) throw new Error('goal is required');
    const payload = { goal: args.goal, format: args.format || 'knowledge_doc' };
    if (args.model_id) payload.model_id = args.model_id;
    let workflowError = null;
    try {
      const startResult = await this.callBackendAPI(ENDPOINTS.CE.GENERATE_SKILL_PACKAGE, payload);
      const sessionId = startResult.session_id;
      if (!sessionId) {
        return { content: [{ type: "text", text: this._formatSkillPackage(startResult) }] };
      }
      for (let i = 0; i < 36; i++) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        const status = await this.callBackendAPI(ENDPOINTS.CE.SESSION(sessionId), null, 'GET');
        const state = status.workflow_state || status.current_state;
        if (state === 'complete') {
          // generate_harness_bundle accepts this id to reuse the SOP, but it was never shown to the user.
          const reuse = `\n\n**Session ID:** \`${sessionId}\` (pass as \`session_id\` to \`generate_harness_bundle\` to reuse this SOP)`;
          return { content: [{ type: "text", text: this._formatSkillPackage(status) + reuse }] };
        }
        if (state === 'failed') {
          workflowError = new Error(`Generation failed: ${status.error || 'Unknown error'}`);
          throw workflowError;
        }
      }
      workflowError = new Error(`Timed out after 180s. Session ID: ${sessionId}`);
      throw workflowError;
    } catch (error) {
      if (error === workflowError) throw error;
      throw new Error(`Failed to generate skill package: ${error.message}`);
    }
  }

  async handleTransformForFramework(args) {
    if (!args.sop_content) throw new Error('sop_content is required');
    if (!args.goal) throw new Error('goal is required');
    if (!args.framework) throw new Error('framework is required');
    const valid = ['langchain_tool', 'autogen_agent', 'claude_skill'];
    if (!valid.includes(args.framework)) throw new Error(`framework must be one of: ${valid.join(', ')}`);
    try {
      const result = await this.callBackendAPI(ENDPOINTS.CE.TRANSFORM, {
        sop_content: args.sop_content, user_goal: args.goal, framework: args.framework
      });
      const code = result.code || result.content || result.result || JSON.stringify(result, null, 2);
      return { content: [{ type: "text", text: `# ${args.framework} Implementation\n\n\`\`\`python\n${code}\n\`\`\`${this._formatSopScore(result.sop_score) ? `\n\n## SOP Completeness${this._formatSopScore(result.sop_score)}` : ''}${this._formatWarnings(result)}\n\n---\n*Transformed by MCP Prompt Optimizer CE*` }] };
    } catch (error) {
      throw new Error(`Failed to transform: ${error.message}`);
    }
  }

  async handleGetCEQuotaStatus() {
    try {
      const result = await this.callBackendAPI(ENDPOINTS.CE.QUOTA, null, 'GET');
      const lines = ['## CE Credit Balance', ''];
      if (result.is_unlimited) {
        lines.push(`Credits: **Unlimited** (${result.credits_used || 0} used this period)`);
      } else {
        lines.push(`Credits: **${result.credits_remaining ?? 'N/A'}** of ${result.credits_limit} remaining (${result.credits_used || 0} used)`);
      }
      lines.push('', '## Available Workflows');
      if (result.workflow_availability) {
        for (const [type, info] of Object.entries(result.workflow_availability)) {
          lines.push(`- ${info.available ? '✓' : '✗'} ${type}: ${info.cost_credits} credit(s)`);
        }
      }
      if (result.message) lines.push('', result.message);
      return { content: [{ type: "text", text: lines.join('\n') }] };
    } catch (error) {
      throw new Error(`Failed to get CE quota: ${error.message}`);
    }
  }

  async handleScoreSop(args) {
    if (!args.sop_content || typeof args.sop_content !== 'string') throw new Error('sop_content is required');
    if (args.sop_content.length > 50000) throw new Error('sop_content is too long (max 50,000 characters)');
    try {
      const payload = { sop_content: args.sop_content };
      if (args.rubric_id) payload.rubric_id = args.rubric_id;
      const result = await this.callBackendAPI(ENDPOINTS.CE.SCORE_SOP, payload);
      return { content: [{ type: "text", text: `# SOP Completeness Score\n${this._formatSopScore(result)}\n\n---\n*Deterministic check, no LLM, no credits used.*` }] };
    } catch (error) {
      throw new Error(`Failed to score SOP: ${error.message}`);
    }
  }

  // Renders the backend's deterministic rubric score (score_pct, present, missing). '' when absent.
  _formatSopScore(score) {
    if (!score || typeof score.score_pct !== 'number') return '';
    const lines = [`\n**Completeness:** ${score.score_pct}% (${score.score}/${score.max_score}, rubric \`${score.rubric_id}\`)`];
    const missing = Array.isArray(score.missing) ? score.missing : [];
    if (missing.length) {
      lines.push('', '**Missing:**');
      for (const m of missing) lines.push(`- ${m.label || m.id}${m.hint ? ` — ${m.hint}` : ''}`);
    }
    return lines.join('\n');
  }

  async handleGenerateHarnessBundle(args) {
    if (!args.sop_content && !args.session_id) {
      return { content: [{ type: "text", text: "Error: provide either sop_content or session_id." }] };
    }
    // Normalize deploy_target: string → [string], array → array, undefined → ["claude_code"]
    let deployTargets;
    if (!args.deploy_target) {
      deployTargets = ["claude_code"];
    } else if (Array.isArray(args.deploy_target)) {
      deployTargets = args.deploy_target;
    } else {
      deployTargets = [args.deploy_target];
    }
    // Guard: empty array falls back to default
    if (deployTargets.length === 0) {
      deployTargets = ["claude_code"];
    }

    const payload = {
      goal: args.goal,
      deploy_target: deployTargets.length === 1 ? deployTargets[0] : deployTargets,
      platform: deployTargets[0],
      user_goal: args.goal,
      sop_content: args.sop_content || "",
    };
    if (args.agent_read_only) payload.agent_read_only = true;
    if (args.agent_harness) payload.agent_harness = args.agent_harness;

    // If session_id provided, first fetch session artifacts for sop_content
    if (args.session_id) {
      try {
        const status = await this.callBackendAPI(ENDPOINTS.CE.SESSION(args.session_id), null, "GET");
        const sop = status.artifacts?.sop_content || status.sop_content || "";
        if (sop) payload.sop_content = sop;
      } catch (sessionErr) {
        console.error(`[handleGenerateHarnessBundle] Could not fetch session ${args.session_id}:`, sessionErr.message || sessionErr);
        // Proceed with empty sop_content; backend will handle gracefully
      }
    }

    try {
      // Bundle generation runs LLM calls server-side and routinely exceeds the 30s default.
      // Validate the save location BEFORE the backend call: bundle generation spends credits, so a bad path must fail first.
      const outDir = resolveOutputDir(args.output_dir);
      const bundleTimeout = Math.max(this.requestTimeout, 180000);
      const result = await this.callBackendAPI(ENDPOINTS.CE.HARNESS_BUNDLE, payload, 'POST', bundleTimeout);
      if (!result._binary || !result.body || result.body.length === 0) {
        throw new Error('Backend returned no ZIP bundle');
      }
      // The backend persists nothing, so this file is the only copy of what the credit paid for.
      fs.mkdirSync(outDir, { recursive: true });
      const baseName = path.basename(result.filename || `harness-${deployTargets[0]}.zip`);
      const outPath = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${baseName}`);
      fs.writeFileSync(outPath, result.body);
      return {
        content: [{
          type: "text",
          text: `# Harness Bundle Ready\n\nDeploy target: **${deployTargets.join(", ")}**\nGoal: ${args.goal}\n\nSaved ${result.body.length} bytes to:\n\`${outPath}\`\n\nUnzip it into your project to wire up the harness.`
        }]
      };
    } catch (error) {
      const msg = error?.message || String(error);
      if (msg.includes("TIER_LIMIT_REACHED")) {
        return { content: [{ type: "text",
          text: `Upgrade required: this deploy target requires Pro tier or higher. Upgrade at /pricing.`
        }] };
      }
      throw error;
    }
  }

  async handleExploreSopApproaches(args) {
    if (!args.goal) {
      return { content: [{ type: "text", text: "Error: goal is required." }] };
    }

    // If blend_description provided, explore then blend in one call chain
    if (args.blend_description) {
      try {
        const explorePayload = {
          goal: args.goal,
          context: args.context || undefined,
          perspective: args.perspective || undefined,
          out_of_scope: args.out_of_scope || undefined,
          success_definition: args.success_definition || undefined,
        };
        const exploreResult = await this.callBackendAPI(ENDPOINTS.CE.SOP_EXPLORE, explorePayload);
        const blendPayload = {
          variants: exploreResult.variants,
          blend_description: args.blend_description,
          goal: args.goal,
        };
        const blendResult = await this.callBackendAPI(ENDPOINTS.CE.SOP_BLEND, blendPayload);
        return {
          content: [{
            type: "text",
            text: `# Blended SOP\n\n${blendResult.sop_content}`
          }]
        };
      } catch (error) {
        throw new Error(`Failed to blend SOP approaches: ${error.message}`);
      }
    }

    // Standard exploration: return 3 variant summaries
    try {
      const payload = {
        goal: args.goal,
        context: args.context || undefined,
        perspective: args.perspective || undefined,
        out_of_scope: args.out_of_scope || undefined,
        success_definition: args.success_definition || undefined,
      };
      const result = await this.callBackendAPI(ENDPOINTS.CE.SOP_EXPLORE, payload);

      const variantSummaries = result.variants.map(v => {
        const rec = v.id === result.recommended ? " *(Recommended)*" : "";
        return `## Variant ${v.id} — ${v.approach.replace('_', '-')}${rec}\n\n${v.content.slice(0, 600)}${v.content.length > 600 ? '\n\n...(truncated)' : ''}`;
      }).join('\n\n---\n\n');

      return {
        content: [{
          type: "text",
          text: `# SOP Exploration Results\n\n**Goal:** ${args.goal}\n**Recommended:** Variant ${result.recommended}\n\n---\n\n${variantSummaries}\n\n---\n\n*Previews only. For one full SOP, call explore_sop_approaches again with blend_description, saying which variant or parts to keep. That call uses credits again.*`
        }]
      };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Error: SOP exploration requires Enterprise tier. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to explore SOP approaches: ${error.message}`);
    }
  }

  async handleGetPromptBySlug(args) {
    if (!args.slug) throw new Error('Slug is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.GET_PROMPT_BY_SLUG(args.slug), null, 'GET');
      let output = `# 📦 Prompt by Slug: \`${args.slug}\`\n\n`;
      output += `**Title:** ${result.title || 'N/A'}\n`;
      output += `**Body:**\n\`\`\`\n${result.optimized_prompt || result.body || ''}\n\`\`\`\n`;
      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: runtime prompt delivery requires Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to fetch prompt by slug: ${error.message}`);
    }
  }

  async handleCompilePrompt(args) {
    if (!args.slug) throw new Error('Slug is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.COMPILE_PROMPT(args.slug), { variables: args.variables || {} });
      const compiled = result.compiled_prompt || result.body || JSON.stringify(result, null, 2);
      return { content: [{ type: "text", text: `# Compiled Prompt\n\n\`\`\`\n${compiled}\n\`\`\`\n` }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: prompt compilation requires Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to compile prompt: ${error.message}`);
    }
  }

  async handleListTemplateVersions(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.TEMPLATE_VERSIONS(args.template_id), null, 'GET');
      // The backend returns a bare JSON array (newest first); keep the object shapes as a fallback.
      const versions = Array.isArray(result) ? result : (result.versions || result.data || []);
      let output = `# 📋 Template Versions\n\n`;
      output += `**Template ID:** \`${args.template_id}\`\n\n`;
      if (versions.length === 0) {
        output += 'No version history found for this template.';
      } else {
        versions.forEach((v, i) => {
          output += `**${i + 1}.** Version ${v.version_number ?? 'N/A'}`;
          if (v.created_at) output += ` — ${v.created_at}`;
          if (v.change_summary) output += `\n   _${v.change_summary}_`;
          output += `\n`;
        });
        output += `\nUse \`rollback_template\` with a version number to restore.`;
      }
      return { content: [{ type: "text", text: output }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: template versioning requires Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to list template versions: ${error.message}`);
    }
  }

  async handleRollbackTemplate(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    if (args.version_number === undefined || args.version_number === null) throw new Error('version_number is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.ROLLBACK_TEMPLATE(args.template_id, args.version_number), {});
      // The backend records a rollback as a new revision carrying the old content.
      const msg = result.message || `Restored the content of version ${args.version_number}`;
      const revision = result.version_number ? `\n**Current version:** ${result.version_number} (content of version ${args.version_number})` : '';
      return { content: [{ type: "text", text: `# ✅ Rollback Complete\n\n${msg}\n\n**Template ID:** \`${args.template_id}\`${revision}` }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: template rollback requires Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to rollback template: ${error.message}`);
    }
  }

  async handlePublishTemplate(args) {
    if (!args.template_id) throw new Error('Template ID is required');
    try {
      const result = await this.callBackendAPI(ENDPOINTS.PUBLISH_TEMPLATE(args.template_id), {});
      const msg = result.message || `Template ${args.template_id} published successfully`;
      return { content: [{ type: "text", text: `# ✅ Template Published\n\n${msg}\n\nThe template is now available for runtime delivery via \`get_prompt_by_slug\`.` }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: template publishing requires Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to publish template: ${error.message}`);
    }
  }

  async handleRunQuickEvaluation(args) {
    if (!args.prompt) throw new Error('prompt is required');
    const body = buildQuickEvaluateBody(args);
    try {
      const result = await this.callBackendAPI(ENDPOINTS.QUICK_EVALUATE, body);
      return { content: [{ type: "text", text: formatQuickEvaluation(result) }] };
    } catch (error) {
      if (error.statusCode === 403) {
        return { content: [{ type: "text", text: `Upgrade required: evaluations require Pro tier or higher. Upgrade at /pricing.\n\nBackend error: ${error.message}` }] };
      }
      throw new Error(`Failed to run quick evaluation: ${error.message}`);
    }
  }

  _formatSkillPackage(result) {
    const sections = ['# Skill Package Generated'];
    const artifacts = result.artifacts || result.steps || {};
    if (typeof artifacts === 'object' && Object.keys(artifacts).length > 0) {
      for (const [key, value] of Object.entries(artifacts)) {
        if (value && typeof value === 'string') sections.push(`\n## ${key}\n\n${value}`);
      }
    } else {
      sections.push('\n```json\n' + JSON.stringify(result, null, 2) + '\n```');
    }
    const score = this._formatSopScore(result.sop_score || (result.result && result.result.sop_score));
    if (score) sections.push(`\n## SOP Completeness${score}`);
    const warn = this._formatWarnings(result);
    if (warn) sections.push(warn);
    sections.push('\n---\n*Generated by MCP Prompt Optimizer CE*');
    return sections.join('\n');
  }

  // Backend CE responses carry a non-fatal `warnings` array (dropped SOP
  // stages, duplicated tables, fabricated headings). Surface it so a degraded
  // artifact travels with the reason instead of shipping silently. Returns ''
  // when there is nothing to report.
  _formatWarnings(result) {
    const w = result && (result.warnings || result.validation_warnings);
    if (!Array.isArray(w) || w.length === 0) return '';
    return `\n\n## ⚠️ Structural Warnings\n\n${w.map(x => `- ${x}`).join('\n')}\n\n` +
      `_The artifact is delivered as-is; review these before use._`;
  }

  _buildUrl(path) {
    return `${this.backendUrl}${path}`;
  }

  async callBackendAPI(endpoint, data, method = 'POST', timeoutMs = this.requestTimeout) {
    return new Promise((resolve, reject) => {
      const url = this._buildUrl(endpoint);
      
      const options = {
        method: method,
        headers: {
          'x-api-key': this.apiKey,
          'Content-Type': 'application/json',
          'User-Agent': `mcp-prompt-optimizer/${packageJson.version}`,
          'Accept': 'application/json',
          'Connection': 'close'
        },
        timeout: timeoutMs
      };

      const client = this.backendUrl.startsWith('https://') ? https : require('http');
      const req = client.request(url, options, (res) => {
        const chunks = [];

        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });

        res.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const responseData = rawBody.toString('utf8');
          try {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              const contentType = res.headers['content-type'] || '';
              if (contentType.includes('application/json') || contentType === '') {
                try {
                  const parsed = JSON.parse(responseData);
                  resolve(parsed);
                } catch (e) {
                  reject(new Error(`Invalid response format: ${e.message}`));
                }
              } else {
                // Binary or non-JSON response (e.g., application/zip) — return metadata
                resolve({
                  _binary: true,
                  contentType,
                  size: rawBody.length,
                  body: rawBody,
                  filename: ((res.headers['content-disposition'] || '').match(/filename="?([^";]+)"?/) || [])[1]
                });
              }
            } else {
              let errorMessage;
              try {
                const error = JSON.parse(responseData);
                errorMessage = (typeof error.detail === 'object' && error.detail !== null)
                  ? formatErrorDetail(error.detail)
                  : (error.detail || error.message || `HTTP ${res.statusCode}`);
              } catch {
                errorMessage = `HTTP ${res.statusCode}: ${responseData}`;
              }
              const httpError = new Error(errorMessage);
              httpError.statusCode = res.statusCode;
              reject(httpError);
            }
          } catch (parseError) {
            reject(new Error(`Invalid response format: ${parseError.message}`));
          }
        });
      });

      req.on('error', (error) => {
        if (error.code === 'ENOTFOUND') {
          reject(new Error(`DNS resolution failed: Cannot resolve ${this.backendUrl.replace(/^https?:\/\//, '')}`));
        } else if (error.code === 'ECONNREFUSED') {
          reject(new Error(`Connection refused: Backend server may be down`));
        } else if (error.code === 'ETIMEDOUT') {
          reject(new Error(`Connection timeout: Backend server is not responding`));
        } else if (error.code === 'ECONNRESET') {
          reject(new Error(`Connection reset: Network instability detected`));
        } else {
          reject(new Error(`Network error: ${error.message}`));
        }
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout - backend may be unavailable'));
      });

      if (method !== 'GET' && data) {
        req.write(JSON.stringify(data));
      }
      req.end();
    });
  }

  formatOptimizationResult(result, context) {
    let output;
    if (result.rules_based) {
      if (result.fallback_mode) {
        output = `# 🔧 Prompt Optimized (Local Rules — backend unreachable)\n\n`;
        output += `*Your API key is fine, but the optimizer service could not be reached just now, so local rule templates were applied. Try again in a moment for full LLM optimization.*\n\n`;
      } else {
        output = `# 🔧 Rules-Based Optimization Applied\n\n`;
        output += `*Optimized using local rule templates. `;
        output += `Check that \`OPTIMIZER_API_KEY\` is set to a valid key for full LLM optimization.*\n\n`;
      }
      output += `**Template:** \`${result.template_used || 'general'}\`\n\n`;
      output += `**Optimized Prompt:**\n\`\`\`\n${result.optimized_prompt}\n\`\`\`\n\n`;
    } else if (result.fallback_mode) {
      output = `# 🔧 Optimized (local rules — backend slow)\n\n`;
      output += `*Backend unavailable this time — applied local rule templates. Try again for LLM optimization.*\n\n`;
      output += `**Optimized Prompt:**\n\`\`\`\n${result.optimized_prompt}\n\`\`\`\n\n`;
    } else if (result.user_notice) {
      output = result.notice_kind === 'failed' ? `# ⚠️ Prompt Returned As Is\n\n` : `# Prompt Left As Is\n\n`;
      output += `> ${result.user_notice}\n\n${result.optimized_prompt}\n\n`;
    } else {
      output = `# 🎯 Optimized Prompt\n\n${result.optimized_prompt}\n\n`;
      if (result.confidence_score < 0.25) {
        output += `> ℹ️ *Low confidence: the service used rule-based optimization for this prompt rather than the LLM. `;
        output += `Try again, or add detail to the prompt for a stronger result.*\n\n`;
      }
    }
    if (result.rules_based) {
      output += `**Confidence:** ${(result.confidence_score * 100).toFixed(1)}% *(rules-based — LLM optimization typically 70–95%)*\n`;
    } else {
      output += `**Confidence:** ${(result.confidence_score * 100).toFixed(1)}%\n`;
    }
    output += `**AI Context:** ${result.metadata?.context_detection?.ai_context || result.metadata?.ai_context || context.detectedContext}\n`;
    if (result.metadata?.routing_score != null) {
      output += `**Routing Score:** ${result.metadata.routing_score.toFixed(3)} (${result.metadata?.routing_tier || 'unknown'})\n`;
    }
    if (result.execution_shape && context.requestedExecutionShape && result.execution_shape !== context.requestedExecutionShape) {
      output += `**Execution Shape:** \`${result.execution_shape}\` *(requested \`${context.requestedExecutionShape}\`, downgraded — your tier doesn't have repair access)*\n`;
    } else if (result.reasoning_effort && result.reasoning_effort !== 'standard') {
      output += `**Reasoning Effort:** \`${result.reasoning_effort}\`\n`;
    }
    if (!result.rules_based && !result.fallback_mode && result.metadata?.model_used) {
      output += `**Model:** ${result.metadata.model_used}\n`;
    }

    if (result.template_saved) {
      output += `\n📁 **Template Auto-Save**\n✅ Automatically saved as template (ID: \`${result.template_id}\`)\n*Confidence threshold: >70% required for auto-save*\n`;
    }
    
    if (result.templates_found?.length) {
      output += `\n📋 **Similar Templates Found**\nFound **${result.templates_found.length}** similar template(s):\n`;
      result.templates_found.slice(0, 3).forEach(t => {
        output += `- ${t.title} (${(t.confidence_score * 100).toFixed(1)}% match) — ID: \`${t.id}\`\n`;
      });
      output += `\n💡 Use \`get_template\` with any ID above to view the full optimized prompt.\n`;
    }
    
    if (result.optimization_insights) {
      const metrics = result.optimization_insights.improvement_metrics;
      if (metrics) {
        output += `\n📊 **Optimization Insights**\n`;
        if (metrics.clarity_improvement) output += `- Clarity: +${(metrics.clarity_improvement * 100).toFixed(1)}%\n`;
        if (metrics.specificity_improvement) output += `- Specificity: +${(metrics.specificity_improvement * 100).toFixed(1)}%\n`;
        if (metrics.context_alignment) output += `- Context Alignment: +${(metrics.context_alignment * 100).toFixed(1)}%\n`;
      }
      
      if (result.optimization_insights.recommendations?.length) {
        output += `\n💡 **Recommendations:**\n`;
        result.optimization_insights.recommendations.forEach(rec => {
          output += `- ${rec}\n`;
        });
      }
    }

    // Add Bayesian insights if available
    if (result.bayesian_insights && context.enableBayesian) {
      output += `\n🧠 **Bayesian Optimization Insights**\n`;
      const bayesian = result.bayesian_insights;
      
      if (bayesian.parameter_optimization) {
        output += `**Parameter Tuning:**\n`;
        if (bayesian.parameter_optimization.temperature_adjustment) {
          output += `- Temperature: ${bayesian.parameter_optimization.temperature_adjustment}\n`;
        }
        if (bayesian.parameter_optimization.goal_prioritization) {
          output += `- Goal Priority: ${bayesian.parameter_optimization.goal_prioritization}\n`;
        }
      }
      
      if (bayesian.performance_prediction) {
        output += `**Performance Prediction:**\n`;
        output += `- Expected Improvement: ${bayesian.performance_prediction.expected_improvement}\n`;
        output += `- Confidence Interval: ${bayesian.performance_prediction.confidence_interval}\n`;
      }
      
      if (bayesian.next_optimization_recommendation) {
        output += `**Next Optimization:**\n`;
        output += `- Suggested Goals: ${bayesian.next_optimization_recommendation.suggested_goals.join(', ')}\n`;
        output += `- Estimated Improvement: ${bayesian.next_optimization_recommendation.estimated_improvement}\n`;
      }
    }
    
    if (!result.fallback_mode) {
      if (result.quota_used != null) {
        if (result.quota_limit == null) {
          // Unlimited plan — show status only, no upsell
          output += `\n📊 **Usage:** ${result.quota_used} optimizations — ✓ Unlimited plan\n`;
        } else {
          const remaining = result.quota_limit - result.quota_used;
          if (result.quota_used >= result.quota_limit) {
            output += `\n📊 **Usage:** ${result.quota_used}/${result.quota_limit} — quota reached. **[Upgrade for more →](https://promptoptimizer.xyz/pricing)**\n`;
          } else if (remaining <= 2) {
            output += `\n📊 **Usage:** ${result.quota_used}/${result.quota_limit} LLM optimizations (${remaining} left) — [Upgrade for more](https://promptoptimizer.xyz/pricing)\n`;
          } else {
            output += `\n📊 **Usage:** ${result.quota_used}/${result.quota_limit} LLM optimizations this month — [Upgrade for more](https://promptoptimizer.xyz/pricing)\n`;
          }
        }
      }
      output += `\n🔗 **Quick Actions**\n- Dashboard: https://promptoptimizer.xyz/dashboard\n- Analytics: https://promptoptimizer.xyz/analytics\n`;
    } else if (!result.fallback_mode) {
      // fallback_mode means the backend was unreachable for a keyed user, so a sign-up pitch would be wrong.
      const confPct = Math.round((result.confidence_score || 0) * 100);
      output += `\n---\n`;
      output += `\n💡 **Unlock LLM Optimization — Free**\n\n`;
      output += `Local rules reached **${confPct}% confidence**. LLM optimization typically achieves **70–95%** — `;
      output += `more specific, context-aware, and effective for your actual intent.\n\n`;
      output += `**Get started free** (no credit card):\n`;
      output += `1. Sign up at https://promptoptimizer.xyz\n`;
      output += `2. Generate your API key at https://promptoptimizer.xyz/dashboard\n`;
      output += `3. Run in your terminal:\n\n`;
      output += `\`\`\`\nnpx mcp-prompt-optimizer connect\n\`\`\`\n\n`;
      output += `You get **20 LLM optimizations/month free**. Upgrade anytime for more.\n`;
    }

    return output;
  }

  formatQuotaStatus(result) {
    let output = `# 📊 Account Status\n\n**Plan:** ${result.tier || 'free'}\n`;
    
    const quota = result.quota || {};
    if (quota.unlimited) {
      output += `**Usage:** 🟢 Unlimited\n`;
    } else {
      const used = quota.used || 0;
      const limit = quota.limit;

      if (limit === undefined || limit === null) {
        output += `**Usage:** ${used} used (limit unavailable — backend did not report a quota limit)\n`;
      } else {
      const percentage = limit > 0 ? ((used / limit) * 100).toFixed(1) : 0;

      let statusIcon = '🟢';
      if (percentage >= 90) statusIcon = '🔴';
      else if (percentage >= 75) statusIcon = '🟡';

      output += `**Usage:** ${statusIcon} ${used}/${limit} (${percentage}%)\n`;

      const remaining = limit - used;
      if (remaining <= 0) {
        output += `\n❌ **Quota Exhausted** — You have no optimizations remaining this month.\n`;
        output += `Upgrade at https://promptoptimizer.xyz/pricing\n`;
        output += `*(Quota resets at the start of your next billing cycle)*\n`;
      } else if (percentage >= 90) {
        output += `\n⚠️ **Critical** — ${remaining} optimization${remaining === 1 ? '' : 's'} remaining. Upgrade at https://promptoptimizer.xyz/pricing\n`;
      } else if (percentage >= 75) {
        output += `\n⚠️ **Warning** — Approaching your monthly limit.\n`;
      }
      }
    }

    output += `\n## ✨ **Available Features**\n`;
    if (result.features) {
      if (result.features.optimization) output += `✅ Prompt Optimization\n`;
      if (result.features.template_search) output += `✅ Template Search & Management\n`;
      if (result.features.template_auto_save) output += `✅ Template Auto-Save\n`;
      if (result.features.optimization_insights) output += `✅ Optimization Insights\n`;
      if (this.bayesianOptimizationEnabled) output += `🧠 Bayesian Optimization\n`;
      if (this.aguiFeatures) output += `⚡ AG-UI Real-time Features\n`;
    }

    if (result.mode) {
      output += `\n## 🔧 **Mode Status**\n`;
      if (result.mode.development) output += `⚙️ Development Mode\n`;
      if (result.mode.mock) output += `🎭 Mock Mode\n`;
      if (result.mode.fallback) output += `🔄 Fallback Mode\n`;
      if (result.mode.offline) output += `📱 Offline Mode\n`;
    }

    output += `\n## 🔗 **Account Management**\n`;
    output += `- Dashboard: https://promptoptimizer.xyz/dashboard\n`;
    output += `- Analytics: https://promptoptimizer.xyz/analytics\n`;
    output += `- Upgrade: https://promptoptimizer.xyz/pricing\n`;

    return output;
  }

  formatTemplateSearchResults(result, originalArgs) {
    let output = `# 🔍 Template Search Results\n\n`;
    
    if (originalArgs.query || originalArgs.ai_context || originalArgs.sophistication_level) {
      output += `**Search Criteria:**\n`;
      if (originalArgs.query) output += `- Query: "${originalArgs.query}"\n`;
      if (originalArgs.ai_context) output += `- AI Context: ${originalArgs.ai_context}\n`;
      if (originalArgs.sophistication_level) output += `- Sophistication: ${originalArgs.sophistication_level}\n`;
      if (originalArgs.complexity_level) output += `- Complexity: ${originalArgs.complexity_level}\n`;
      output += `\n`;
    }
    
    output += `Found **${result.total}** template(s)\n\n`;
    
    if (!result.templates || result.templates.length === 0) {
      output += `📭 **No Templates Found**\n`;
      const hasActiveFilters = originalArgs.query || originalArgs.ai_context || originalArgs.sophistication_level || originalArgs.complexity_level;
      if (hasActiveFilters) {
        output += `No templates matched your filters. Try removing \`ai_context\` or \`query\` filters.\n`;
      } else {
        output += `You don't have any saved templates yet. Templates are automatically saved when optimization confidence is >70%.\n`;
        output += `Run \`optimize_prompt\` to start building your template library.\n`;
      }
    } else {
      output += `## 📋 **Template Results**\n`;
      result.templates.forEach((t, index) => {
        const confidence = t.confidence_score ? `${(t.confidence_score * 100).toFixed(1)}%` : 'N/A';
        const preview = t.optimized_prompt ? t.optimized_prompt.substring(0, 60) + '...' : 'Preview unavailable';
        
        output += `### ${index + 1}. ${t.title}\n`;
        output += `- **Confidence:** ${confidence}\n`;
        output += `- **ID:** \`${t.id}\`\n`;
        output += `- **Preview:** ${preview}\n`;
        if (t.ai_context) output += `- **Context:** ${t.ai_context}\n`;
        if (t.optimization_goals && t.optimization_goals.length) {
          output += `- **Goals:** ${t.optimization_goals.join(', ')}\n`;
        }
        output += `\n`;
      });
      
      output += `## 💡 **Template Usage Guide**\n`;
      output += `- Copy prompts for immediate use\n`;
      output += `- Use template IDs to reference specific templates\n`;
      output += `- High-confidence templates (>80%) are most reliable\n`;
    }

    if (result.fallback_mode) {
      output += `\n⚠️ **Search Temporarily Unavailable**\n${result.message}\n`;
    }

    return output;
  }

  formatOptimizationInsights(insights) {
    let output = `# 🧠 Bayesian Optimization Insights\n\n`;
    
    if (insights.bayesian_status) {
      const status = insights.bayesian_status;
      output += `## 📊 **Status Overview**\n`;
      output += `- **Status:** ${status.optimization_active ? '🟢 Active' : '🔴 Inactive'}\n`;
      output += `- **Total Optimizations:** ${status.total_optimizations}\n`;
      output += `- **Improvement Rate:** ${status.improvement_rate}\n`;
      output += `- **System Confidence:** ${(status.confidence_score * 100).toFixed(1)}%\n\n`;
    }
    
    if (insights.parameter_insights) {
      const params = insights.parameter_insights;
      output += `## 🎯 **Parameter Analysis**\n`;
      
      if (params.most_effective_goals) {
        output += `**Most Effective Goals:**\n`;
        params.most_effective_goals.forEach(goal => {
          output += `- ${goal}\n`;
        });
        output += `\n`;
      }
      
      if (params.context_performance) {
        output += `**Context Performance:**\n`;
        Object.entries(params.context_performance).forEach(([context, score]) => {
          const percentage = (score * 100).toFixed(1);
          const icon = score >= 0.9 ? '🟢' : score >= 0.8 ? '🟡' : '🔴';
          output += `- ${context}: ${icon} ${percentage}%\n`;
        });
        output += `\n`;
      }
      
      if (params.optimization_trends) {
        output += `**Trends:** ${params.optimization_trends}\n\n`;
      }
    }
    
    if (insights.recommendations && insights.recommendations.length) {
      output += `## 💡 **Optimization Recommendations**\n`;
      insights.recommendations.forEach((rec, index) => {
        output += `${index + 1}. ${rec}\n`;
      });
      output += `\n`;
    }
    
    output += `## 🔗 **Advanced Analytics**\n`;
    output += `- Full Analytics: https://promptoptimizer.xyz/analytics\n`;
    output += `- Performance Dashboard: https://promptoptimizer.xyz/dashboard\n`;
    
    return output;
  }

  formatRealTimeStatus(status) {
    let output = `# ⚡ AG-UI Real-Time Status\n\n`;
    const metrics = status.metrics || {};

    output += `## 🚀 **Service Status**\n`;
    output += `- **AG-UI Status:** ${status.status === 'healthy' ? '🟢 Healthy' : '🔴 Degraded'}\n\n`;

    output += `## 📈 **Current Activity**\n`;
    output += `- **Active Sessions:** ${metrics.active_sessions ?? 'unknown'}\n`;
    output += `- **Total Connections:** ${metrics.total_connections ?? 'unknown'}\n`;
    output += `- **Total Optimizations:** ${metrics.total_optimizations ?? 'unknown'}\n`;
    if (metrics.uptime_seconds !== undefined) {
      output += `- **Uptime:** ${Math.round(metrics.uptime_seconds)}s\n`;
    }
    output += `\n`;

    if (metrics.features_enabled) {
      output += `## ⚡ **Available Features**\n`;
      for (const [feature, enabled] of Object.entries(metrics.features_enabled)) {
        if (enabled) output += `✅ ${feature}\n`;
      }
      output += `\n`;
    }

    output += `## 🔗 **Real-Time Access**\n`;
    output += `- Live Dashboard: https://promptoptimizer.xyz/live\n`;
    output += `- WebSocket Endpoint: Available via API\n`;

    return output;
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }
}

async function startValidatedMCPServer() {
  console.error(`🚀 MCP Prompt Optimizer - Professional Cloud Server v${packageJson.version}\n`);
  console.error(`🧠 Bayesian Optimization: ${process.env.ENABLE_BAYESIAN_OPTIMIZATION === 'true' ? 'Enabled' : 'Disabled'}`);
  console.error(`⚡ AG-UI Features: ${process.env.ENABLE_AGUI_FEATURES === 'true' ? 'Enabled' : 'Disabled'}\n`);
  
  try {
    const apiKey = process.env.OPTIMIZER_API_KEY;
    if (!apiKey) {
      console.error('❌ API key required. Get one free at https://promptoptimizer.xyz/dashboard');
      process.exit(1);
    }
    
    // SECURITY: No development mode bypass - backend validation required
    const manager = new CloudApiKeyManager(apiKey);
    console.error('🔧 Validating API key...\n');
    const validation = await manager.validateAndPrepare();
    
    console.error('🔧 Starting MCP server...\n');
    const mcpServer = new MCPPromptOptimizer();
    console.error('✅ MCP server ready for connections');
    
    // Enhanced status display
    const quotaDisplay = validation.quotaStatus.unlimited ? 
      'Unlimited' : 
      `${validation.quotaStatus.remaining}/${validation.quotaStatus.limit} remaining`;
    
    console.error(`📊 Plan: ${validation.tier} | Quota: ${quotaDisplay}`);
    
    if (validation.mode.mock) console.error('🎭 Running in mock mode');
    if (validation.mode.development) console.error('⚙️ Development mode active');
    if (validation.mode.fallback) console.error('🔄 Fallback mode active');
    if (validation.mode.offline) console.error('📱 Offline mode active');
    
    await mcpServer.run();
  } catch (error) {
    console.error(`❌ Failed to start MCP server: ${error.message}`);
    process.exit(1);
  }
}

async function runConnectWizard() {
  const readline = require('readline');
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  // Known MCP client config locations keyed by [client, platform]
  const CLIENT_CONFIGS = [
    {
      name: 'Claude Desktop',
      paths: {
        win32:  path.join(os.homedir(), 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'),
        darwin: path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        linux:  path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json'),
      },
      serverKey: 'mcp-prompt-optimizer',
    },
    {
      name: 'Cursor',
      paths: {
        win32:  path.join(os.homedir(), '.cursor', 'mcp.json'),
        darwin: path.join(os.homedir(), '.cursor', 'mcp.json'),
        linux:  path.join(os.homedir(), '.cursor', 'mcp.json'),
      },
      serverKey: 'mcp-prompt-optimizer',
    },
    {
      name: 'VS Code Cline / Roo',
      paths: {
        win32:  path.join(os.homedir(), 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
        darwin: path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
        linux:  path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      },
      serverKey: 'mcp-prompt-optimizer',
    },
    {
      name: 'Continue.dev',
      paths: {
        win32:  path.join(os.homedir(), '.continue', 'config.json'),
        darwin: path.join(os.homedir(), '.continue', 'config.json'),
        linux:  path.join(os.homedir(), '.continue', 'config.json'),
      },
      serverKey: 'mcp-prompt-optimizer',
    },
  ];

  function safeWriteConfig(filePath, newConfig) {
    const backupPath = filePath + '.bak';
    // Backup
    if (fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, backupPath);
    }
    try {
      const serialized = JSON.stringify(newConfig, null, 2);
      fs.writeFileSync(filePath, serialized, 'utf8');
      // Verify round-trip
      JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      // Restore backup on any failure
      if (fs.existsSync(backupPath)) {
        fs.copyFileSync(backupPath, filePath);
      }
      throw e;
    }
  }

  function patchConfig(config, serverKey, apiKey) {
    if (!config.mcpServers) config.mcpServers = {};
    if (config.mcpServers[serverKey]) {
      if (!config.mcpServers[serverKey].env) config.mcpServers[serverKey].env = {};
      config.mcpServers[serverKey].env.OPTIMIZER_API_KEY = apiKey;
    } else {
      config.mcpServers[serverKey] = {
        command: 'npx',
        args: ['-y', 'mcp-prompt-optimizer'],
        env: { OPTIMIZER_API_KEY: apiKey },
      };
    }
    return config;
  }

  console.log('\n🔌 Prompt Optimizer — Connect Wizard\n');

  // Detect which clients are installed
  const platform = process.platform;
  const found = CLIENT_CONFIGS
    .map(c => ({ ...c, configPath: c.paths[platform] || c.paths.linux }))
    .filter(c => fs.existsSync(c.configPath));

  if (found.length === 0) {
    console.log('❌ No supported MCP client config found. Supported clients:');
    CLIENT_CONFIGS.forEach(c => {
      const p = c.paths[platform] || c.paths.linux;
      console.log(`   ${c.name}: ${p}`);
    });
    console.log('\nOpen your MCP client first to create its config file, then re-run this command.');
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  function askApiKey(cb) {
    rl.question('Paste your API key (get one free at https://promptoptimizer.xyz/dashboard): ', (key) => {
      cb((key || '').trim());
    });
  }

  function askClient(clients, cb) {
    console.log('Multiple MCP clients detected. Which one should be configured?');
    clients.forEach((c, i) => console.log(`  ${i + 1}) ${c.name}`));
    rl.question('Enter number (or press Enter for all): ', (ans) => {
      const n = parseInt(ans, 10);
      if (!ans.trim()) {
        cb(clients);
      } else if (n >= 1 && n <= clients.length) {
        cb([clients[n - 1]]);
      } else {
        console.log('Invalid selection, configuring all.');
        cb(clients);
      }
    });
  }

  function applyToClients(clients, apiKey) {
    rl.close();
    let ok = 0;
    for (const client of clients) {
      let config;
      try {
        config = JSON.parse(fs.readFileSync(client.configPath, 'utf8'));
      } catch (e) {
        console.log(`❌ Could not read ${client.name} config: ${e.message}`);
        continue;
      }
      try {
        const patched = patchConfig(config, client.serverKey, apiKey);
        safeWriteConfig(client.configPath, patched);
        console.log(`✅ ${client.name} — configured (${client.configPath})`);
        ok++;
      } catch (e) {
        console.log(`❌ Could not write ${client.name} config: ${e.message}`);
        console.log('   Try running as administrator, or edit the file manually.');
      }
    }
    if (ok > 0) {
      console.log('\n👉 Restart your MCP client(s) to activate LLM optimization.');
      console.log('   Free plan: 20 LLM optimizations/month.');
      console.log('   Upgrade at https://promptoptimizer.xyz/pricing\n');
    }
  }

  askApiKey((apiKey) => {
    if (!apiKey.startsWith('sk-')) {
      rl.close();
      console.log('\n❌ Invalid key — must start with "sk-". Get one at https://promptoptimizer.xyz/dashboard');
      process.exit(1);
    }
    if (found.length === 1) {
      applyToClients(found, apiKey);
    } else {
      askClient(found, (chosen) => applyToClients(chosen, apiKey));
    }
  });
}

function printCliHelp() {
  console.log(`MCP Prompt Optimizer v${packageJson.version}

Usage:
  mcp-prompt-optimizer                    Start the MCP server (used by MCP clients)
  mcp-prompt-optimizer connect            Interactive wizard: add API key to Claude Desktop config
  mcp-prompt-optimizer check-status       Check API key and quota status
  mcp-prompt-optimizer validate-key       Validate API key with backend
  mcp-prompt-optimizer diagnose           Run comprehensive diagnostic
  mcp-prompt-optimizer clear-cache        Clear validation cache
  mcp-prompt-optimizer help               Show this help
  mcp-prompt-optimizer version            Show version information`);
}

function printCliVersion() {
  console.log(packageJson.version);
}

const CLI_COMMANDS = {
  connect: runConnectWizard,
  'check-status': () => require('./lib/check-status')().then(() => process.exit(0)),
  'validate-key': () => require('./lib/validate-key')().then(() => process.exit(0)),
  'clear-cache': () => require('./lib/clear-cache')().then(() => process.exit(0)),
  diagnose: () => require('./lib/diagnose')().then(() => process.exit(0)),
  help: printCliHelp,
  '--help': printCliHelp,
  '-h': printCliHelp,
  version: printCliVersion,
  '--version': printCliVersion,
  '-v': printCliVersion,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd) {
    startValidatedMCPServer();
  } else if (CLI_COMMANDS[cmd]) {
    CLI_COMMANDS[cmd]();
  } else {
    console.error(`❌ Unknown command: ${cmd}\n`);
    printCliHelp();
    process.exit(1);
  }
}

module.exports = { MCPPromptOptimizer, formatErrorDetail };