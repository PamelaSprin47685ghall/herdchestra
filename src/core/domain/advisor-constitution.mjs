// The Criticizer's constitution is authored separately from the solver's.
export const ADVISOR_CONSTITUTION_START = "<!-- herdchestra:advisor-constitution v1 -->";
export const ADVISOR_CONSTITUTION_END = "<!-- /herdchestra:advisor-constitution -->";

export function renderAdvisorConstitution(preamble, raw) {
	const prompt = raw.trim();
	if (!prompt || prompt.includes(ADVISOR_CONSTITUTION_START) || prompt.includes(ADVISOR_CONSTITUTION_END)) {
		throw new Error("Invalid standalone Criticizer constitution");
	}
	return [ADVISOR_CONSTITUTION_START, preamble, prompt, ADVISOR_CONSTITUTION_END].join("\n\n");
}
