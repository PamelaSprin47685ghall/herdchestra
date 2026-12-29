import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createProjectImports } from "../../src/ui/runtime/project-imports.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { archive, defaults, prepare, projectClient } from "../../web/src/lib/project-import";

const managers = [];
const roots = [];
afterEach(async () => {
	for (const server of managers.splice(0)) await server.close();
	for (const path of roots.splice(0)) rmSync(path, { force: true, recursive: true });
});

async function fixture(remoteOnly = false) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "herd-import-")));
	roots.push(root);
	const token = crypto.randomUUID();
	const fileEnv = {
		HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [root], bearer: ["browse", "projects"] }),
		HERD_OMP_FILE_SOCKET: join(root, "reader.sock"),
	};
	const server = await createManagerServer({ preferredPort: 0, token, importRoot: root, remoteOnly, fileEnv });
	managers.push(server);
	const api = server.url + "/api/projects/";
	const post = (path, body, extra) => fetch(api + path, { method: "POST", body, headers: { Authorization: "Bearer " + token, ...extra } });
	const id = crypto.randomUUID().replaceAll("-", "");
	async function send(bytes, kind, name = "code") {
		const start = await post("start?id=" + id, JSON.stringify({ name, size: bytes.length, kind }));
		if (!start.ok) return start;
		const hash = createHash("sha256").update(bytes).digest("hex");
		const chunk = await post("chunk?id=" + id + "&index=0", bytes, { "X-Content-SHA256": hash });
		expect(chunk.ok).toBe(true);
		return post("finish?id=" + id);
	}
	return { root, api, post, id, send, token };
}

function file(path, value) {
	return { path, file: new File([value], path.split("/").at(-1)) };
}

describe("project imports", () => {
	test("folder batches preserve byte order, empty directories and resume keys across selections", async () => {
		const entries = Array.from({ length: 520 }, (_, i) => file(String(i).padStart(3, "0"), String(i)));
		entries.push({ path: "empty" });
		const source = { kind: "folder", entries };
		const data = await prepare(source, defaults);
		const index = JSON.stringify(entries.map(e => [e.path, e.file?.size ?? null]));
		const content = entries.slice(0, 520).map((_, i) => i).join("");
		expect(await data.blob.text()).toBe(index.length.toString(16).padStart(8, "0") + index + content);
		expect(data.count).toBe(520);
		expect((await prepare({ ...source, entries: entries.reverse() }, defaults)).stamp).toBe(data.stamp);
	});

	test("changing filters cancels pending scans before more metadata is accessed", async () => {
		const controller = new AbortController();
		const source = { kind: "folder", entries: [
			{ path: ".gitignore", file: { size: 1, async text() { controller.abort(); return ""; } } },
			{ path: "a", file: { get size() { throw new Error("stale scan"); } } },
		] };
		await expect(prepare(source, defaults, { signal: controller.signal, progress() {} })).rejects.toMatchObject({ name: "AbortError" });
	});

	test("the workspace lists playground alongside new and imported projects without changing existing files", async () => {
		const { post, send, root } = await fixture();
		const playground = join(root, "playground");
		mkdirSync(playground);
		writeFileSync(join(playground, "existing.txt"), "original");
		expect(await (await post("open", "playground")).json()).toEqual({ cwd: playground });
		expect((await post("create", "playground")).status).toBe(409);
		expect(await (await post("create", "demo")).json()).toEqual({ cwd: join(root, "demo") });
		const data = await prepare({ kind: "folder", entries: [file("sample.txt", "imported")] }, defaults);
		const response = await send(Buffer.from(await data.blob.arrayBuffer()), "folder", "sample");
		expect((await response.json()).cwd).toBe(join(root, "sample"));
		expect(await (await post("folders")).json()).toEqual({ root, names: ["demo", "playground", "sample"] });
		expect(readdirSync(playground)).toEqual(["existing.txt"]);
		expect(readFileSync(join(playground, "existing.txt"), "utf8")).toBe("original");
		expect(readFileSync(join(root, "sample", "sample.txt"), "utf8")).toBe("imported");
	});

	test("selective folder import preserves paths, binary data and empty directories", async () => {
		const { send, root } = await fixture();
		const source = { kind: "folder", entries: [
			file(".gitignore", "*.log\n"), file("src/.gitignore", "!ok.log\n"), file("src/ok.log", "ok"),
			file("trace.log", "no"), file("src/中文", new Uint8Array([0, 255])), file("node_modules/a", "no"),
			file(".env", "no"), file(".git/config", "no"), { path: "empty" },
		] };
		const data = await prepare(source, defaults);
		expect(data.count).toBe(4);
		expect((await prepare(source, { gitignore: false, generated: false, git: true, private: true })).count).toBe(8);
		const reply = await send(Buffer.from(await data.blob.arrayBuffer()), "folder");
		expect(reply.status).toBe(200);
		expect((await reply.json()).cwd).toBe(join(root, "code"));
		expect(readdirSync(join(root, "code")).sort()).toEqual([".gitignore", "empty", "src"]);
		expect(readFileSync(join(root, "code/src/中文"))).toEqual(Buffer.from([0, 255]));
	});

	test("authentication, origin, operator and digest checks precede publication", async () => {
		const { root, post, api, id } = await fixture();
		expect((await fetch(api + "info", { method: "POST" })).status).toBe(401);
		expect((await post("info", null, { origin: "https://other.invalid" })).status).toBe(403);
		expect((await (await fixture(true)).post("info")).status).toBe(403);
		const start = name => post("start?id=" + id, JSON.stringify({ size: 1, kind: "zip", name }));
		expect((await start("../bad")).status).toBe(400);
		writeFileSync(join(root, "taken"), "unchanged");
		expect((await start("taken")).status).toBe(409);
		expect((await start("valid")).ok).toBe(true);
		expect((await post("chunk?id=" + id + "&index=0", "x", { "X-Content-SHA256": "0".repeat(64) })).status).toBe(422);
		expect((await post("finish?id=" + id)).ok).toBe(false);
		expect((await post("cancel?id=" + id)).ok).toBe(true);
		expect(readdirSync(join(root, ".incoming"))).toEqual([]);
		expect(readFileSync(join(root, "taken"), "utf8")).toBe("unchanged");
	});

	test("resumes verified chunks without sending the acknowledged prefix twice", async () => {
		const { api, token, root } = await fixture();
		const indices = [];
		const client = projectClient(token, (path, options) => {
			const url = path.replace("/api/projects/", api);
			if (url.includes("/chunk?")) indices.push(new URL(url).searchParams.get("index"));
			return fetch(url, options);
		});
		const data = await prepare({ kind: "folder", entries: [file("large", new Uint8Array(5 * 1024**2))] }, defaults);
		const abort = new AbortController();
		const info = await client.info(abort.signal);
		const job = await client.start("big", "folder", data, info);
		await expect(job.run(abort.signal, () => abort.abort())).rejects.toThrow();
		expect(readdirSync(root)).toEqual([".incoming"]);
		await job.run(new AbortController().signal, p => expect(p.resumed).toBe(info.chunk));
		expect(indices).toEqual(["0", "1"]);
		expect(statSync(join(root, "big/large")).size).toBe(5 * 1024**2);
	});

	for (const ext of ["zip", "tar", "tar.gz"]) {
		test("stream " + ext + " and restore a single wrapper directory", async () => {
			const { send, root } = await fixture();
			const path = join(root, "source." + ext);
			const gen = Bun.spawnSync(["python3", "-I", "-c", [
				"import sys, pathlib, shutil",
				"p = pathlib.Path(sys.argv[1]); d = p/'project'; d.mkdir()",
				"s = d/'run'; s.write_text('test'); s.chmod(0o755)",
				"if sys.argv[2] != 'zip': (d/'copy').symlink_to('run')",
				"shutil.make_archive(str(p/'source'), sys.argv[2], p, 'project')",
			].join("\n"), root, ext === "tar.gz" ? "gztar" : ext]);
			expect(gen.exitCode).toBe(0);
			const bytes = readFileSync(path);
			const source = archive(new File([bytes], path));
			expect((await send(bytes, source.kind)).ok).toBe(true);
			expect(readFileSync(join(root, "code/run"), "utf8")).toBe("test");
			expect(statSync(join(root, "code/run")).mode & 64).toBe(64);
			if (ext !== "zip") expect(readlinkSync(join(root, "code/copy"))).toBe("run");
		});
	}

	test("invalid folder entries and truncated archives never publish a partial project", async () => {
		const data = await prepare({ kind: "folder", entries: [file("one", "ok"), file("../two", "bad")] },
			{ ...defaults, gitignore: false });
		for (const [kind, bytes] of [["folder", Buffer.from(await data.blob.arrayBuffer())], ["tar", Buffer.from("invalid")]]) {
			const { root, send } = await fixture();
			expect((await send(bytes, kind)).status).toBe(422);
			expect(readdirSync(root)).toEqual([".incoming"]);
		}
	});
});

describe("authorized project folders", () => {
	function projects() {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "herd-folders-")));
		roots.push(base);
		const root = join(base, "Projects");
		const fileEnv = {
			HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [base], browser: ["browse", "projects"] }),
			HERD_OMP_FILE_SOCKET: join(base, "reader.sock"),
		};
		const service = createProjectImports(root, fileEnv);
		const call = (action, name, owner = "browser") =>
			service.handle(new Request("http://localhost/api/projects/" + action, { method: "POST", body: name,
				headers: name ? { "content-length": String(Buffer.byteLength(name)) } : {} }), owner);
		return { root, base, fileEnv, service, call };
	}

	test("create and reopen only immediate projects, keeping grants scoped to the browser and folder identity", async () => {
		const { root, call, service } = projects();
		expect(await (await call("folders")).json()).toEqual({ root, names: [] });
		const name = "示例项目 1";
		const cwd = join(root, name);
		expect(await (await call("create", name)).json()).toEqual({ cwd });
		expect(statSync(cwd).mode & 0o077).toBe(0);
		expect(service.permits(cwd, "browser")).toBe(true);
		expect(service.permits(cwd, "other")).toBe(false);
		expect((await call("create", name)).status).toBe(409);
		expect(await (await call("open", name, "other")).json()).toEqual({ cwd });
		expect(service.permits(cwd, "other")).toBe(true);
		renameSync(cwd, cwd + "-old");
		mkdirSync(cwd);
		expect(service.permits(cwd, "browser")).toBe(false);
	});

	test("only show project directories and reject links, private names and paths", async () => {
		const { root, base, call } = projects();
		mkdirSync(root);
		for (const name of ["node_modules", ".incoming", "visible"]) mkdirSync(join(root, name));
		writeFileSync(join(root, "file"), "text");
		symlinkSync(base, join(root, "alias"));
		expect((await (await call("folders")).json()).names).toEqual(["visible"]);
		for (const name of ["../outside", "a/b", "/tmp", "node_modules", ".incoming", "alias", "file"]) {
			expect((await call("open", name)).ok).toBe(false);
			expect((await call("create", name)).ok).toBe(false);
		}
		renameSync(root, root + "-old");
		symlinkSync(base, root);
		expect((await call("folders")).ok).toBe(false);
		expect((await call("create", "other")).ok).toBe(false);
		expect(readdirSync(base)).not.toContain("other");
	});

	test("browsing alone never grants folder creation or imports", async () => {
		const { root, base, fileEnv } = projects();
		const readOnly = createProjectImports(root, {
			...fileEnv, HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [base], browser: ["browse"] }),
		});
		for (const action of ["create", "start", "chunk", "finish", "info"]) {
			const request = new Request("http://localhost/api/projects/" + action, { method: "POST" });
			expect((await readOnly.handle(request, "paired")).status).toBe(403);
		}
		expect(readdirSync(base)).toHaveLength(0);
	});

	test("require configured file access for the specific client and root", async () => {
		const { root, base, fileEnv, call } = projects();
		expect((await call("folders", undefined, null)).status).toBe(403);
		const request = new Request("http://localhost/api/projects/folders", { method: "POST" });
		for (const service of [createProjectImports(root), createProjectImports(base + "-outside", fileEnv)]) {
			expect((await service.handle(request, "browser")).status).toBe(403);
		}
	});
});
