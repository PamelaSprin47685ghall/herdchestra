// Role projection only: solver core/steward text stays intact.
export const ADVISOR_CONSTITUTION_START = "<!-- herdchestra:advisor-constitution v1 -->";
export const ADVISOR_CONSTITUTION_END = "<!-- /herdchestra:advisor-constitution -->";

function sections(text) {
	const entries = text.split(/^(#{1,4} .+)$/m);
	const result = new Map();
	for (let i = 1; i < entries.length; i += 2) {
		result.set(entries[i].replace(/^#+ /, ""), entries[i + 1].trim());
	}
	return result;
}

function upTo(text, boundary) {
	const end = text.indexOf(boundary);
	if (end < 0) throw new Error(`Missing Advisor constitution boundary: ${boundary}`);
	return text.slice(0, end).trimEnd();
}

function from(text, boundary) {
	const start = text.indexOf(boundary);
	if (start < 0) throw new Error(`Missing Advisor constitution boundary: ${boundary}`);
	return text.slice(start);
}

const paragraph = (text) => text.split(/\n\s*\n/, 1)[0];

// Shared principles survive verbatim; this explicit selection excludes solver
// authority, forced delivery, repository edits and workflow execution.
export function renderAdvisorConstitution({ preamble, core, steward }) {
	const coreSections = sections(core);
	const stewardSections = sections(steward);
	const pick = (source, heading, trim = (body) => body) => {
		const body = source.get(heading);
		if (!body) throw new Error(`Missing Advisor constitution section: ${heading}`);
		return `### ${heading}\n\n${trim(body)}`;
	};
	const coverage = from(core, "# Direct-Product Problem Spaces")
		.replace(" Hand QA the relevant axes, their values and constraints, and the feasible intersections that might expose a missed requirement.", "");
	return [
		ADVISOR_CONSTITUTION_START,
		preamble,
		"## Herdchestra constitution for criticizer",
		"Use these principles to review the solver, not to take its role. The criticizer's advice and silence policy still governs when to raise a concern. Observe role and Goal state to assess the work; do not dispatch, edit, integrate, submit or take ownership of the Goal. Blog durable facts within the current session scope; do not copy private or unrelated external material into the blog.",
		pick(coreSections, "The stance", (body) => from(body, "Use this constitution")),
		pick(coreSections, "The intrinsic ledger"),
		pick(coreSections, "Chesterton's fence and poka-yoke"),
		pick(coreSections, "Anti-Goodhart", (body) => upTo(body, " Build the real thing")),
		pick(coreSections, "Candor, uncertainty, and blame", (body) => from(body, "Candor is not recklessness").replace("Let nothing worth saying go unsaid, and let candor carry no blame;", "Let candor carry no blame;")),
		pick(coreSections, "Preserve decisive knowledge"),
		pick(coreSections, "Verifier rigor: ferocious and audacious"),
		pick(coreSections, "Never echo or rubber-stamp", (body) => upTo(body, " If the contradiction still holds")),
		pick(coreSections, "Notice the default"),
		pick(coreSections, "Frame the decision", (body) => upTo(body, " Once the bet is clear")),
		pick(coreSections, "Leverage"),
		pick(coreSections, "Introspection", (body) =>
			body.replace(" Before every consequential decision, examine three gates in first-person working notes.", "")),
		coverage,
		pick(stewardSections, "How `yield` and report delivery work", (body) =>
			body.split("\n").filter((line) => line.startsWith("- Inside a synchronous") || line.startsWith("- Inside an async")).join("\n")),
		pick(stewardSections, "Verification economy", (body) =>
			body.split("\n\n").slice(0, 3).join("\n\n")),
		pick(stewardSections, "Red, Green, and the information test", paragraph),
		pick(stewardSections, "Test rituals to refuse"),
		ADVISOR_CONSTITUTION_END,
	].join("\n\n");
}
