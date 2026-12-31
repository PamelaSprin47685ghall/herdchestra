// A provider can return a successful completion whose text is a diagnostic.
// Match the start, not mentions of errors within a genuine follow-up.
const diagnostics = [
	/^you do not have a valid license\b/i,
	/^(?:api |provider |upstream |model |server |authentication |connection )?error\s*[:：]/i,
	/^http(?:\/\d(?:\.\d)?)?\s+[45]\d\d(?:$|[:：])/i,
	/^(?:http(?:\/\d(?:\.\d)?)?\s+)?[45]\d\d[:\s]+(?:error|bad gateway|unauthorized|forbidden|service unavailable|too many requests|internal server error|gateway timeout|not found|bad request)\b/i,
	/^(?:(?:invalid|incorrect) api key|rate limit exceeded|quota exceeded|insufficient quota|unable to connect to (?:the )?model service)\b/i,
	/^(?:无法连接模型服务，请检查网络或稍后重试|模型服务暂不可用|模型请求失败[:：]|授权失败[:：]|请求过于频繁，请稍后重试)/,
	/^\{\s*"(?:error|error_code)"\s*:/,
];

export function isPredictionDiagnostic(value) {
	if (typeof value !== "string") return false;
	const text = value.trim();
	const message = text.replace(/^[⚠️⛔❌`\s*"“]+/u, "");
	return diagnostics.some(pattern => pattern.test(message));
}
