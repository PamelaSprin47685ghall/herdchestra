import { filePolicy } from "./file-policy.mjs";
import { serveFileReader } from "./file-reader.mjs";

if (import.meta.main) {
	const config = filePolicy(process.env);
	if (!config) throw new Error("Missing or invalid file reader configuration");
	serveFileReader(config);
}
