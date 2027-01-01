import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confinedReleaseDir } from "../.github/scripts/prepare-emdash-release.mjs";
import {
  computePackageChecksum,
  expectedListingMedia,
  fetchReleaseRecord,
  recordMatches,
  releaseVerificationPlan,
  resolvePdsEndpoint,
} from "../.github/scripts/verify-registry-release.mjs";
import { prepareListingMedia } from "../scripts/registry-release-media.mjs";

const PUBLISHER = "did:plc:ekk4pjmkh3k3ql2kfoex3qt4";
const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

test("publisher resolution does not fetch loopback, link-local, credentialed or query URLs", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error("fetched");
  };
  for (const did of ["did:web:127.0.0.1", "did:web:example.com@127.0.0.1", "did:web:169.254.169.254", "did:web:localhost"]) {
    calls = 0;
    await assert.rejects(() => resolvePdsEndpoint(did, fetchImpl), did);
    assert.equal(calls, 0, did);
  }

  const urls = [];
  await assert.rejects(() => resolvePdsEndpoint(PUBLISHER, async (url, init) => {
    urls.push(String(url));
    assert.equal(init?.redirect, "error");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: PUBLISHER,
        service: [{ id: "#atproto_pds", serviceEndpoint: "http://169.254.169.254/latest/meta-data?" }],
      }),
    };
  }));
  assert.deepEqual(urls, [`https://plc.directory/${PUBLISHER}`]);

  await assert.rejects(() => resolvePdsEndpoint("did:web:pds.example.test", async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: "did:web:other.example.test",
      service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example.test" }],
    }),
  })));
});

test("a public DID resolves to its https PDS without following redirects", async () => {
  const endpoint = await resolvePdsEndpoint("did:web:pds.example.test", async (url, init) => {
    assert.equal(String(url), "https://pds.example.test/.well-known/did.json");
    assert.equal(init?.redirect, "error");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: "did:web:pds.example.test",
        service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example.test" }],
      }),
    };
  });
  const parsed = new URL(endpoint);
  assert.equal(parsed.origin, "https://pds.example.test");
  assert.equal(parsed.username, "");
  assert.equal(parsed.search, "");
  assert.equal(parsed.hash, "");

  let called = false;
  await assert.rejects(() => fetchReleaseRecord("http://127.0.0.1", PUBLISHER, "dinkus-coupons", "0.1.0", async () => {
    called = true;
    return { ok: false, status: 500, json: async () => ({}) };
  }));
  assert.equal(called, false);
});

test("release byte verification is not replaced by a version-only check", () => {
  assert.equal(releaseVerificationPlan({}), "http");
  assert.equal(releaseVerificationPlan({ publisherDid: PUBLISHER, bundleFile: "bundle.tar.gz" }), "pds");
  assert.throws(() => releaseVerificationPlan({ publisherDid: PUBLISHER }));
  assert.throws(() => releaseVerificationPlan({ bundleFile: "bundle.tar.gz" }));
});

test("listing media helper handles optional media cleanly and rejects wrong slug or tag", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupons-media-empty-"));
  try {
    await mkdir(join(root, ".emdash-release"), { recursive: true });
    const manifestPath = join(root, ".emdash-release/emdash-plugin.jsonc");
    const outputPath = join(root, "github-output.txt");
    await writeFile(manifestPath, JSON.stringify({
      slug: "dinkus-coupons",
      version: "0.1.0",
    }));

    const result = await prepareListingMedia({
      root,
      manifestFile: ".emdash-release/emdash-plugin.jsonc",
      ref: "refs/tags/v0.1.0",
      githubOutput: outputPath,
    });
    assert.deepEqual(result, { pluginDirectory: ".emdash-release", images: [] });
    assert.equal(await readFile(outputPath, "utf8"), "plugin-directory=.emdash-release\n");

    const media = await expectedListingMedia(manifestPath);
    assert.deepEqual(media, { icon: [], banner: [], screenshots: [] });

    const bundle = Buffer.from("tarball-bytes");
    const matched = recordMatches({
      package: "dinkus-coupons",
      version: "0.1.0",
      artifacts: {
        package: {
          checksum: computePackageChecksum(bundle),
          blob: { size: bundle.byteLength, mimeType: "application/gzip" },
        },
      },
    }, {
      slug: "dinkus-coupons",
      version: "0.1.0",
      checksum: computePackageChecksum(bundle),
      size: bundle.byteLength,
      media,
    });
    assert.equal(matched.ok, true);

    await assert.rejects(() => prepareListingMedia({
      root,
      manifestFile: ".emdash-release/emdash-plugin.jsonc",
      ref: "refs/tags/v0.2.0",
    }));

    await writeFile(manifestPath, JSON.stringify({
      slug: "wrong-slug",
      version: "0.1.0",
    }));
    await assert.rejects(() => prepareListingMedia({
      root,
      manifestFile: ".emdash-release/emdash-plugin.jsonc",
      ref: "refs/tags/v0.1.0",
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listing checksums stay inside the manifest directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupons-media-"));
  try {
    const manifestDir = join(root, "release");
    const outside = join(root, "outside");
    await mkdir(manifestDir);
    await mkdir(outside);
    const secret = join(outside, "secret.png");
    await writeFile(secret, PNG);
    await writeFile(join(manifestDir, "icon.png"), PNG);
    const manifestPath = join(manifestDir, "emdash-plugin.jsonc");
    await writeFile(manifestPath, JSON.stringify({
      release: { artifacts: { icon: { file: secret }, screenshots: [] } },
    }));
    await assert.rejects(() => expectedListingMedia(manifestPath));
    await writeFile(manifestPath, JSON.stringify({
      release: { artifacts: { icon: { file: "./icon.png" }, screenshots: [] } },
    }));
    const media = await expectedListingMedia(manifestPath);
    assert.equal(media.icon.length, 1);
    assert.equal(media.icon[0].contentType, "image/png");
    assert.equal(media.icon[0].size, PNG.byteLength);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listing images are copied cleanly when declared and rejected through symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupons-copy-"));
  try {
    const outside = join(root, "outside");
    await mkdir(join(root, "assets/listing"), { recursive: true });
    await mkdir(join(root, "release"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(root, "assets/listing/icon.png"), PNG);
    await writeFile(join(root, "release/emdash-plugin.jsonc"), JSON.stringify({
      slug: "dinkus-coupons",
      version: "0.1.0",
      release: { artifacts: { icon: { file: "assets/listing/icon.png" }, screenshots: [] } },
    }));

    const copied = await prepareListingMedia({
      root,
      manifestFile: "release/emdash-plugin.jsonc",
      ref: "refs/tags/v0.1.0",
    });
    assert.deepEqual(copied, {
      pluginDirectory: "release",
      images: ["release/assets/listing/icon.png"],
    });
    assert.deepEqual(await readFile(join(root, "release/assets/listing/icon.png")), Buffer.from(PNG));

    await rm(join(root, "release/assets"), { recursive: true, force: true });
    await symlink(outside, join(root, "release/assets"));
    await assert.rejects(() => prepareListingMedia({
      root,
      manifestFile: "release/emdash-plugin.jsonc",
      ref: "refs/tags/v0.1.0",
    }));
    assert.deepEqual(await readFile(join(outside, "listing/icon.png")).then(() => ["wrote"], () => []), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release output cannot leave the repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupons-out-"));
  try {
    const outside = join(root, "outside");
    await mkdir(join(root, "repo"));
    await mkdir(outside);
    await symlink(outside, join(root, "repo", "linked"));
    const repo = join(root, "repo");
    await assert.rejects(() => confinedReleaseDir(repo, ".."));
    await assert.rejects(() => confinedReleaseDir(repo, "/tmp"));
    await assert.rejects(() => confinedReleaseDir(repo, "linked/escape"));
    const kept = await confinedReleaseDir(repo, ".emdash-release");
    assert.equal(kept, join(repo, ".emdash-release"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
