// Adapt only trusted OMP advisor cards at solver context composition; leave
// persisted messages, role, attribution, identity, wake and severity unchanged.
function renderCriticizerCard(message) {
	if (
		message?.role !== "custom" ||
		message.customType !== "advisor" ||
		message.attribution !== "agent" ||
		typeof message.content !== "string"
	) return message;
	const content = message.content
		.replace(/^The following is an aggregated review from other models\./, "The following is an aggregated review from criticizers.")
		.replace(/^<advisory(?=[ >])[^>]*>/gm, (tag) => {
			if (tag.includes(' role="criticizer"')) return tag;
			return tag.replace(/ advisor="([^"]*)"/, ' source="$1"').replace(/>$/, ' role="criticizer">');
		});
	return content === message.content ? message : { ...message, content };
}

export function withCriticizerCards(result, original) {
	const messages = result?.messages ?? original;
	if (!Array.isArray(messages)) return result;
	const rendered = messages.map(renderCriticizerCard);
	if (rendered.every((item, index) => item === messages[index])) return result;
	return { ...result, messages: rendered };
}
