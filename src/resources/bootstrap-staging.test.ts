import { describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { getEmbeddedFS, makeTmpDir, stageBootstrapFiles } from "."

const noopLogger = () => {}

describe("stageBootstrapFiles", () => {
  test("writes bootstrap scripts and nested workspace files into destDir", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-staging-")
    await stageBootstrapFiles(tmpDir.path, noopLogger)

    const expected = [
      "init.sh",
      "node_certs.sh",
      "workspace/package.json",
      "workspace/aube-workspace.yaml",
      "workspace/tsconfig.json",
      "workspace/entrypoint",
      "workspace/sandy.ts",
    ]
    for (const name of expected) {
      const stat = await fs.stat(path.join(tmpDir.path, name))
      expect(stat.isFile()).toBe(true)
    }
  })

  test("workspace step copies all runtime files without bootstrap machinery", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-workspace-")
    const bootstrapDir = path.join(tmpDir.path, "bootstrap")
    const workspaceDir = path.join(tmpDir.path, "workspace")
    await stageBootstrapFiles(bootstrapDir, noopLogger)
    await fs.writeFile(path.join(bootstrapDir, "workspace", ".runtime-config"), "runtime")

    const init = await fs.readFile(path.join(bootstrapDir, "init.sh"), "utf-8")
    const testInit = path.join(tmpDir.path, "init.sh")
    await fs.writeFile(
      testInit,
      init.replaceAll("/tmp/bootstrap", bootstrapDir).replaceAll(" /workspace", ` ${workspaceDir}`),
    )
    const process = Bun.spawn(["sh", testInit, "workspace"], { stdout: "pipe", stderr: "pipe" })
    expect(await process.exited).toBe(0)

    expect((await fs.readdir(workspaceDir)).sort()).toEqual([
      ".runtime-config",
      "aube-workspace.yaml",
      "entrypoint",
      "package.json",
      "sandy.ts",
      "tsconfig.json",
    ])
    for (const name of await fs.readdir(workspaceDir)) {
      expect(await fs.readFile(path.join(workspaceDir, name), "utf-8")).toBe(
        await fs.readFile(path.join(bootstrapDir, "workspace", name), "utf-8"),
      )
    }
    const entrypoint = await fs.stat(path.join(workspaceDir, "entrypoint"))
    expect(entrypoint.mode & 0o111).toBe(0o111)
  })

  test("creates a certs/ subdirectory inside destDir", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-staging-certs-")
    await stageBootstrapFiles(tmpDir.path, noopLogger)
    const stat = await fs.stat(path.join(tmpDir.path, "certs"))
    expect(stat.isDirectory()).toBe(true)
  })

  test("resolves without throwing when Netskope cert is absent", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-staging-no-cert-")
    await expect(stageBootstrapFiles(tmpDir.path, noopLogger)).resolves.toBeUndefined()
  })

  test("does not write to stderr when a noop logger is supplied", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-staging-nolog-")
    const stderrLines: string[] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk: string | Uint8Array) => {
      stderrLines.push(chunk.toString())
      return true
    }
    try {
      await stageBootstrapFiles(tmpDir.path, noopLogger)
    } finally {
      process.stderr.write = originalWrite
    }
    expect(stderrLines.join("")).not.toContain("Netskope")
  })

  test("staged file content matches embedded FS source", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-staging-content-")
    await stageBootstrapFiles(tmpDir.path, noopLogger)
    const memfs = await getEmbeddedFS()
    const embeddedInit = memfs.readFileSync("/bootstrap/init.sh", "utf-8").toString()
    const stagedInit = await fs.readFile(path.join(tmpDir.path, "init.sh"), "utf-8")
    expect(stagedInit).toBe(embeddedInit)
  })
})

async function runDependenciesStep(
  tmpDir: string,
  failUntilAttempt: number,
): Promise<{ exitCode: number; invocations: string[] }> {
  const bootstrapDir = path.join(tmpDir, "bootstrap")
  const workspaceDir = path.join(tmpDir, "workspace")
  const binDir = path.join(tmpDir, "bin")
  const logFile = path.join(tmpDir, "aube-calls.log")
  const countFile = path.join(tmpDir, "aube-count")
  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await stageBootstrapFiles(bootstrapDir, noopLogger)

  const fakeAube = path.join(binDir, "aube")
  await fs.writeFile(
    fakeAube,
    [
      "#!/bin/sh",
      "set -eu",
      `count_file="${countFile}"`,
      `log_file="${logFile}"`,
      'count=0; [ -f "$count_file" ] && count="$(cat "$count_file")"',
      "count=$((count + 1))",
      'echo "$count" > "$count_file"',
      'echo "$*" >> "$log_file"',
      `if [ "$count" -le ${failUntilAttempt} ]; then exit 1; fi`,
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )

  const init = await fs.readFile(path.join(bootstrapDir, "init.sh"), "utf-8")
  const testInit = path.join(tmpDir, "init.sh")
  await fs.writeFile(
    testInit,
    init
      .replaceAll("/tmp/bootstrap", bootstrapDir)
      .replaceAll(" /workspace", ` ${workspaceDir}`)
      .replaceAll("readonly INSTALL_RETRY_DELAY=2", "readonly INSTALL_RETRY_DELAY=0"),
  )

  const proc = Bun.spawn(["sh", testInit, "dependencies"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
  })
  const exitCode = await proc.exited
  const invocations = (await fs.readFile(logFile, "utf-8")).trim().split("\n")
  return { exitCode, invocations }
}

describe("init.sh dependencies step", () => {
  test("passes tuned concurrency and retry flags without --prefer-offline on first attempt", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-deps-ok-")
    const { exitCode, invocations } = await runDependenciesStep(tmpDir.path, 0)

    expect(exitCode).toBe(0)
    expect(invocations).toHaveLength(1)
    expect(invocations[0]).toBe(
      "install --network-concurrency=16 --fetch-retries=6 --fetch-retry-factor=2 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000",
    )
  })

  test("retries transient failures with --prefer-offline to reuse cached packuments", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-deps-retry-")
    const { exitCode, invocations } = await runDependenciesStep(tmpDir.path, 2)

    expect(exitCode).toBe(0)
    expect(invocations).toHaveLength(3)
    expect(invocations[0]).not.toContain("--prefer-offline")
    expect(invocations[1]).toContain("install --prefer-offline ")
    expect(invocations[2]).toContain("install --prefer-offline ")
  })

  test("exits non-zero after exhausting all attempts", async () => {
    await using tmpDir = await makeTmpDir("bootstrap-deps-fail-")
    const { exitCode, invocations } = await runDependenciesStep(tmpDir.path, 99)

    expect(exitCode).toBe(1)
    expect(invocations).toHaveLength(3)
  })
})
