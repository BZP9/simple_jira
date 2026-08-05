// Ollama service — local AI suggestions for worklog descriptions. No DOM.
//
// Entirely optional and entirely local: prompts go to whatever model the
// user configured on their own machine, never off it. Every failure path
// here (Ollama not running, CORS not configured, model missing, timeout)
// resolves to an OllamaError with an actionable message — the caller is
// expected to show it, not swallow it. This must never block logging work;
// callers treat a suggestion as a nice-to-have, not a prerequisite.

export class OllamaError extends Error {
  constructor(message) {
    super(message);
    this.name = "OllamaError";
  }
}

const DEFAULT_ENDPOINT = "http://localhost:11434";
const DEFAULT_MODEL = "gemma4:latest";

async function getSettings() {
  const { aiEndpoint, aiModel } = await browser.storage.local.get(["aiEndpoint", "aiModel"]);
  return {
    endpoint: (aiEndpoint || DEFAULT_ENDPOINT).replace(/\/+$/, ""),
    model: aiModel || DEFAULT_MODEL
  };
}

// Capped so a chatty day (many commits, wide diffs) can't blow up the prompt
// — the model only needs enough signal to write one sentence, not a changelog.
const MAX_GIT_COMMITS = 8;

function formatGitCommits(commits) {
  if (!commits || !commits.length) return null;
  return commits.slice(0, MAX_GIT_COMMITS).map(c => {
    const stat = c.statSummary ? `\n  ${c.statSummary.replace(/\n/g, "\n  ")}` : "";
    return `- ${c.subject}${stat}`;
  }).join("\n");
}

function buildPrompt({ ticketKey, ticketSummary, durationLabel, pastDescriptions, gitCommits }) {
  const pastText = pastDescriptions.length
    ? pastDescriptions.map(d => `- ${d}`).join("\n")
    : "（無）";
  const gitText = formatGitCommits(gitCommits);
  const gitSection = gitText
    ? `\n今天在對應 repo 的 git commits（實際改動，比票標題可信）:\n${gitText}\n`
    : "";
  return `你是協助工程師填寫 Jira worklog 描述的助手。根據以下資訊，用繁體中文產生「一句」簡短的工作紀錄描述（15-30字），不要加引號、不要加解釋、只輸出這一句話。

票號: ${ticketKey}
票標題: ${ticketSummary || "（無標題）"}
本次工作時長: ${durationLabel}
這張票過去寫過的描述（參考語氣，不要照抄）:
${pastText}
${gitSection}
輸出:`;
}

/**
 * Ask the local model for one worklog description line. `pastDescriptions`
 * should be this ticket's own history (most recent first) so the model
 * matches the user's usual phrasing instead of writing generic filler.
 * `gitCommits` (optional) is that day's commits from the ticket's bound
 * repo — see services/gitrepos.js and services/gitlog.js.
 */
export async function suggestDescription({
  ticketKey, ticketSummary, durationLabel, pastDescriptions = [], gitCommits = []
}) {
  const { endpoint, model } = await getSettings();
  const prompt = buildPrompt({ ticketKey, ticketSummary, durationLabel, pastDescriptions, gitCommits });

  let res;
  try {
    res = await browser.runtime.sendMessage({
      action: "ollamaGenerate",
      url: `${endpoint}/api/generate`,
      payload: {
        model,
        prompt,
        stream: false,
        think: false,
        options: { temperature: 0.4 }
      }
    });
  } catch (err) {
    throw new OllamaError(`Background script unreachable (${err.message || err}). Reload the add-on.`);
  }

  if (!res) {
    throw new OllamaError("Background script did not answer. Reload the add-on.");
  }
  if (res.error) throw new OllamaError(res.error);
  if (!res.ok) throw new OllamaError(`Ollama HTTP ${res.status}`);

  const raw = (res.data && res.data.response) || "";
  const text = raw.trim().replace(/^["「『]+|["」』]+$/g, "");
  if (!text) throw new OllamaError(`${model} returned an empty suggestion — try again or check the model name in settings.`);
  return text;
}
