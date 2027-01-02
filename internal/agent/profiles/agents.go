package profiles

import (
	"fmt"
	"slices"
	"strings"

	"github.com/podium-ade/podium/pkg/spec"
)

// An agent backend is the harness a turn runs on, together with the credential it spends.
// A playbook names one; the profile supplies the default.
//
// Every backend in this file is the SAME runtime image driving the SAME harness. What
// changes is where the harness sends its requests and which credential it spends. That is
// why this is a field and not a second image.
const (
	AgentClaude = "claude"
	AgentGrok   = "grok"
	AgentOpenAI = "openai"
	AgentGemini = "gemini"
)

// DefaultAgent is what a profile that names no agent runs on. It is Claude because that is
// the backend this project's runtime image was built and proved against.
const DefaultAgent = AgentClaude

// The providers a backend spends a credential from. A provider is a set of credentials and
// an endpoint; a backend is a harness pointed at one.
const (
	ProviderAnthropic = "anthropic"
	ProviderXAI       = "xai"
	ProviderOpenAI    = "openai"
	ProviderGoogle    = "google"
)

// The reasoning-effort levels. They are the Claude Agent SDK's own vocabulary. xAI's
// reasoning_effort shares the first four and has no `max`. The current Claude and GPT-6
// models take `max`. The catalogue below is what says so per model.
const (
	EffortLow    = "low"
	EffortMedium = "medium"
	EffortHigh   = "high"
	EffortXHigh  = "xhigh"
	EffortMax    = "max"
)

// fullEfforts is every level the current Claude and GPT-6 models accept.
var fullEfforts = []string{EffortLow, EffortMedium, EffortHigh, EffortXHigh, EffortMax}

// grokEfforts stops at xhigh: xAI's reasoning_effort has no `max`.
var grokEfforts = []string{EffortLow, EffortMedium, EffortHigh, EffortXHigh}

// geminiEfforts is the Gemini API's thinking levels this vocabulary shares: low, medium and
// high. It has no xhigh or max, and its `minimal` is not a level here.
var geminiEfforts = []string{EffortLow, EffortMedium, EffortHigh}

// geminiEffortsXHigh is for the Gemini models that also take xhigh (Gemini 4 Neon and
// Hydrogen, and Gemini Helium).
var geminiEffortsXHigh = []string{EffortLow, EffortMedium, EffortHigh, EffortXHigh}

// grokEffortsNoXHigh is for the Grok models that document xhigh as a synonym for high.
// Offering a level that silently means another one is worse than not offering it.
var grokEffortsNoXHigh = []string{EffortLow, EffortMedium, EffortHigh}

// Model is one model a backend can be pointed at.
type Model struct {
	ID            string
	DisplayName   string
	Note          string
	ContextTokens int
	// Efforts are the levels this model accepts, weakest first. Empty means the model takes
	// no effort setting at all, and naming one for it is refused.
	Efforts []string
}

// Backend is one agent backend: a harness, the credential it spends, and its models.
type Backend struct {
	ID          string
	DisplayName string
	Provider    string
	Note        string
	// DefaultModel is what a profile naming this backend and no model runs.
	DefaultModel string
	Models       []Model
}

// Backends is the catalogue, in the order the picker shows it.
//
// It is deliberately a curated shortlist rather than whatever the provider's model list
// endpoint returns today: this is also the validator, and a picker of forty ids nobody has
// heard of is not a picker. A model that is not here is still usable — a model id is free
// text everywhere it is set, and only a *known* id has its effort levels checked.
var Backends = []Backend{{
	ID:           AgentClaude,
	DisplayName:  "Claude",
	Provider:     ProviderAnthropic,
	Note:         "The Claude Agent SDK against Anthropic's API.",
	DefaultModel: "claude-opus-5-5",
	Models: []Model{
		{
			ID: "claude-opus-5-5", DisplayName: "Claude Opus 5.5",
			Note: "The default. For long-running agentic coding and knowledge work.", ContextTokens: 1_000_000,
			Efforts: fullEfforts,
		},
		{
			ID: "claude-opus-5-6", DisplayName: "Claude Opus 5.6",
			Note:          "The newest Opus. For long-running agentic coding and knowledge work.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-sonnet-5-6", DisplayName: "Claude Sonnet 5.6",
			Note:          "The best combination of speed and intelligence.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-sonnet-5-5", DisplayName: "Claude Sonnet 5.5",
			Note:          "The previous Sonnet. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-haiku-5-5", DisplayName: "Claude Haiku 5.5",
			Note:          "Fastest and cheapest of the 5.5 models.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-haiku-4-5", DisplayName: "Claude Haiku 4.5",
			Note:          "Fastest and cheapest. Takes no effort setting.",
			ContextTokens: 200_000,
		},
		{
			ID: "claude-opus-5", DisplayName: "Claude Opus 5",
			Note:          "The previous pin. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-sonnet-5", DisplayName: "Claude Sonnet 5",
			Note:          "An older Sonnet.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-fable-5-2", DisplayName: "Claude Fable 5.2",
			Note:          "The most capable model. Faster than Fable 5.1, and costs less.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
		{
			ID: "claude-fable-5-1", DisplayName: "Claude Fable 5.1",
			Note:          "The previous Fable, and the most expensive. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_000_000, Efforts: fullEfforts,
		},
	},
}, {
	ID:           AgentGrok,
	DisplayName:  "Grok",
	Provider:     ProviderXAI,
	Note:         "The same harness, pointed at xAI's Anthropic-compatible endpoint.",
	DefaultModel: "grok-4.7",
	Models: []Model{
		{
			ID: "grok-4.7", DisplayName: "Grok 4.7",
			Note: "The default. Flagship for code and agentic work.", ContextTokens: 500_000,
			Efforts: grokEfforts,
		},
		{
			ID: "grok-4.6", DisplayName: "Grok 4.6",
			Note: "The previous flagship. Takes the same effort levels, including xhigh.", ContextTokens: 500_000,
			Efforts: grokEfforts,
		},
		{
			ID: "grok-4.5", DisplayName: "Grok 4.5",
			Note:          "The previous generation. xhigh is treated as high, so it is not offered.",
			ContextTokens: 500_000, Efforts: grokEffortsNoXHigh,
		},
		{
			ID: "grok-4.3", DisplayName: "Grok 4.3",
			Note: "A million tokens of context.", ContextTokens: 1_000_000,
			Efforts: grokEffortsNoXHigh,
		},
	},
}, {
	ID:           AgentOpenAI,
	DisplayName:  "OpenAI",
	Provider:     ProviderOpenAI,
	Note:         "The same harness, pointed at OpenAI's API — or at ChatGPT's Codex backend after a subscription sign-in.",
	DefaultModel: "gpt-6.2-sol",
	Models: []Model{
		{
			ID: "gpt-6.2-sol", DisplayName: "GPT-6.2 Sol",
			Note: "The default. For everyday work and multi-step workflows, at 6.1 Sol's price.", ContextTokens: 1_050_000,
			Efforts: fullEfforts,
		},
		{
			ID: "gpt-6.3-astra", DisplayName: "GPT-6.3 Astra",
			Note:          "The most capable model, and the most expensive. For demanding professional work.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
		{
			ID: "gpt-6.2-astra", DisplayName: "GPT-6.2 Astra",
			Note:          "The previous Astra, at the same price. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
		{
			ID: "gpt-6.1-sol", DisplayName: "GPT-6.1 Sol",
			Note:          "The previous Sol. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
		{
			ID: "gpt-6.1-terra", DisplayName: "GPT-6.1 Terra",
			Note:          "Fast and efficient. For visual reasoning, computer use, and writing.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
		{
			ID: "gpt-6-luna", DisplayName: "GPT-6 Luna",
			Note:          "Fastest and cheapest. For focused, high-volume tasks.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
		{
			ID: "gpt-6-astra", DisplayName: "GPT-6 Astra",
			Note:          "An older Astra. Pin it when a playbook is tuned to it.",
			ContextTokens: 1_050_000, Efforts: fullEfforts,
		},
	},
}, {
	ID:           AgentGemini,
	DisplayName:  "Gemini",
	Provider:     ProviderGoogle,
	Note:         "The same harness, pointed at Google's Gemini API.",
	DefaultModel: "gemini-3.8-flash",
	Models: []Model{
		{
			ID: "gemini-3.8-flash", DisplayName: "Gemini 3.8 Flash",
			Note: "The default. Built for long-horizon coding and agentic work.", ContextTokens: 1_048_576,
			Efforts: geminiEfforts,
		},
		{
			ID: "gemini-4-carbon", DisplayName: "Gemini 4 Carbon",
			Note:          "The most capable Gemini model, and the most expensive. For the longest, hardest work.",
			ContextTokens: 1_048_576, Efforts: geminiEfforts,
		},
		{
			ID: "gemini-4-neon", DisplayName: "Gemini 4 Neon",
			Note:          "Between Carbon and Hydrogen: close to Carbon, for less.",
			ContextTokens: 1_048_576, Efforts: geminiEffortsXHigh,
		},
		{
			ID: "gemini-4-hydrogen", DisplayName: "Gemini 4 Hydrogen",
			Note:          "The cheapest Gemini 4, for everyday work.",
			ContextTokens: 1_048_576, Efforts: geminiEffortsXHigh,
		},
		{
			ID: "gemini-helium", DisplayName: "Gemini Helium",
			Note:          "For high-volume work and parallel subagents, at Hydrogen's price.",
			ContextTokens: 1_048_576, Efforts: geminiEffortsXHigh,
		},
		{
			ID: "gemini-3.5-flash-lite", DisplayName: "Gemini 3.5 Flash Lite",
			Note:          "Fastest and cheapest. For focused, high-volume tasks.",
			ContextTokens: 1_048_576, Efforts: geminiEfforts,
		},
		{
			ID: "gemini-3.1-pro-preview", DisplayName: "Gemini 3.1 Pro Preview",
			Note:          "The Pro line, still a preview. Reasoning-first, for complex problems.",
			ContextTokens: 1_048_576, Efforts: geminiEfforts,
		},
	},
}}

// Tools is the harness's tool vocabulary, and the set a playbook's allowed_tools is held to.
// It mirrors KnownTools in agent/runtime/src/opencode.ts.
//
// THIS CHANGED VOCABULARY when the harness did. Playbooks used to name the Claude Agent SDK's
// tools — Read, Grep, Bash — and the harness that runs them now calls the same things
// `read`, `grep`, `bash`. The names are validated rather than case-folded on the way
// through, because a silent remap would quietly work for the tools whose names happen to
// match and quietly drop the ones that do not. A playbook that names a tool nobody has is
// refused when it is loaded or saved, which is the cheapest place to find out.
//
// It changed again with opencode 2, which renamed bash to shell and task to subagent and
// folded list, patch and todoread into other tools. Those old names are LegacyTools: a
// playbook saved with them still loads, and the runtime turns each into the tool it became
// (LegacyTools in agent/runtime/src/opencode.ts). That map is explicit, so it is not the
// silent remap the paragraph above refuses.
var Tools = []string{
	"shell", "edit", "write", "read", "glob", "grep",
	"webfetch", "websearch", "subagent", "todowrite",
}

// LegacyTools are opencode 1's tool names, still accepted in a playbook, and what each became.
var LegacyTools = map[string]string{
	"bash":     "shell",
	"task":     "subagent",
	"list":     "glob",
	"patch":    "edit",
	"todoread": "todowrite",
}

// validTool reports whether the harness has a tool by this name, under its own name or an
// opencode 1 one.
func validTool(name string) bool {
	_, legacy := LegacyTools[name]
	return legacy || slices.Contains(Tools, name)
}

// SecretFor is the reserved Podium secret a provider's credential is stored as, and
// KeyEnvFor is where that credential lands in a task container.
//
// They are derived from the provider id rather than listed, so adding a provider is one
// catalogue entry and not a pair of constants somebody has to remember to write. The two
// spellings they produce for the providers that exist today are asserted against the
// constants below, which is what stops the derivation drifting from them.
func SecretFor(provider string) string { return "podium.agent." + provider + "_api_key" }

// PersonalSecretFor is the personal secret one person's own credential for a provider is
// stored as, on that person's list. A turn that person asks for spends it before SecretFor.
func PersonalSecretFor(provider string) string { return spec.PersonalModelKeySecretName(provider) }

// CredentialSecretFor is the secret a credential lives in: the global one when owner is
// empty, the person's own otherwise.
func CredentialSecretFor(provider, owner string) string {
	if owner == "" {
		return SecretFor(provider)
	}
	return PersonalSecretFor(provider)
}

// ProviderSettingKey is the conductor settings row that describes a stored credential: how
// it was obtained, by whom, and when it expires. The global credential's is
// "provider.<id>"; one person's is "provider.<id>@<login>".
func ProviderSettingKey(provider, owner string) string {
	if owner == "" {
		return "provider." + provider
	}
	return "provider." + provider + "@" + owner
}

// KeyEnvFor is the environment variable name for a provider's credential.
func KeyEnvFor(provider string) string { return strings.ToUpper(provider) + "_API_KEY" }

// FindBackend is the backend with this id, or false. An empty id is DefaultAgent.
func FindBackend(id string) (Backend, bool) {
	if id == "" {
		id = DefaultAgent
	}
	for _, b := range Backends {
		if b.ID == id {
			return b, true
		}
	}
	return Backend{}, false
}

// FindModel is a known model of a backend, or false. An unknown id is not an error
// anywhere: it is how a model released after this binary was built gets used.
func (b Backend) FindModel(id string) (Model, bool) {
	for _, m := range b.Models {
		if m.ID == id {
			return m, true
		}
	}
	return Model{}, false
}

// backendOf is the backend that offers this model, or false. A model id is unique across
// the catalogue, which is what makes "picking a model picks its backend" well defined.
func backendOf(model string) (Backend, bool) {
	for _, b := range Backends {
		if _, ok := b.FindModel(model); ok {
			return b, true
		}
	}
	return Backend{}, false
}

// AgentNames is every backend id, for an error message.
func AgentNames() []string {
	out := make([]string, 0, len(Backends))
	for _, b := range Backends {
		out = append(out, b.ID)
	}
	return out
}

// Efforts is every level any model here accepts, weakest first.
var Efforts = fullEfforts

// Choice is what a turn actually runs on. Every field is resolved: Agent and Model are
// never empty, and Effort is empty only when nothing anywhere named one, which means the
// model's own default.
type Choice struct {
	Agent  string
	Model  string
	Effort string
	// CredentialOwner is whose credential the turn spends: the login of the person who
	// asked, when they saved their own for this backend's provider, or empty for the global
	// one an admin set. The conductor decides it once per turn, after the person is known,
	// so the secret a turn is handed and the endpoint its brief names agree.
	CredentialOwner string
}

// Override is a per-turn choice of backend, model and effort. Every field is optional and
// an empty one means "whatever the level below says" — the playbook, then the profile.
//
// It exists so that "which job" and "what runs it" are two decisions rather than one. A
// playbook's model is a default; without an override the only way to run one playbook on another
// model is a second playbook that differs by a single field.
type Override struct {
	Agent  string
	Model  string
	Effort string
}

// Empty reports whether this override asks for nothing.
func (o Override) Empty() bool { return o.Agent == "" && o.Model == "" && o.Effort == "" }

// ValidateOverride holds a per-turn override to the same catalogue a playbook is held to. It
// is the API boundary's check: a level the chosen model does not accept is refused when it
// is asked for, not when the turn fails.
//
// The override is checked on its own terms, so a caller that names only an effort is checked
// against the model it will inherit — which is why Resolve runs first and this takes the
// resolved triple.
func ValidateOverride(c Choice) error { return validateTriple(c.Agent, c.Model, c.Effort) }

// validAgent refuses an agent id that names no backend. An empty id means "the default"
// everywhere and is always fine.
func validAgent(agent string) error {
	if strings.TrimSpace(agent) == "" {
		return nil
	}
	if _, ok := FindBackend(agent); !ok {
		return fmt.Errorf("agent %q is not one this conductor runs (have %s)",
			agent, strings.Join(AgentNames(), ", "))
	}
	return nil
}

// validEffort refuses a level no model anywhere accepts. It is the check that can be made
// without knowing which model will run; validateTriple is the one that knows.
func validEffort(effort string) error {
	if strings.TrimSpace(effort) == "" {
		return nil
	}
	for _, e := range Efforts {
		if e == effort {
			return nil
		}
	}
	return fmt.Errorf("effort %q is not a level (have %s)", effort, strings.Join(Efforts, ", "))
}

// validateTriple holds an effective (agent, model, effort) to the catalogue.
//
// The strictness is uneven on purpose. An unknown AGENT is refused: it names a harness that
// does not exist, so nothing could run it. An unknown MODEL is accepted: providers ship
// models faster than this binary is rebuilt, and refusing one would make Podium the reason
// a new model cannot be used. An EFFORT is only checked against a model the catalogue
// knows — for an unknown model there is nothing to check it against, so it is passed
// through and the provider gets to be the one that refuses it.
func validateTriple(agent, model, effort string) error {
	if err := validAgent(agent); err != nil {
		return err
	}
	if err := validEffort(effort); err != nil {
		return err
	}
	effort = strings.TrimSpace(effort)
	if effort == "" {
		return nil
	}
	b, _ := FindBackend(agent)
	m, known := b.FindModel(strings.TrimSpace(model))
	if !known {
		return nil
	}
	if len(m.Efforts) == 0 {
		return fmt.Errorf("%s takes no effort setting", m.ID)
	}
	for _, e := range m.Efforts {
		if e == effort {
			return nil
		}
	}
	return fmt.Errorf("effort %q is not one %s accepts (have %s)",
		effort, m.ID, strings.Join(m.Efforts, ", "))
}
