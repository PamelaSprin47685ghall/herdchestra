export type PromptInputFilePart = {
	type?: string;
	filename?: string;
	mediaType?: string;
	url?: string;
	[key: string]: unknown;
};

export function splitUnsupportedUploadFiles(files: FileList | readonly File[]): {
	accepted: File[];
	supported: File[];
	unsupported: File[];
	message?: string;
} {
	const accepted = Array.from(files);
	return { accepted, supported: accepted, unsupported: [] };
}
