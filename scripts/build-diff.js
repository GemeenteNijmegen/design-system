/* eslint-env node */
/**
 * Compare the tarball of every public workspace package, as built from this checkout, with the tarball of the
 * version that is currently published on npm (the `latest` dist-tag).
 *
 * The local tarball comes from `pnpm pack` (which also rewrites `workspace:` ranges), the published tarball from
 * `npm pack <name>@latest`. Only the public registry is read, so no npm token is needed. The registry is passed on
 * the command line, so a registry setting in an .npmrc cannot change what the build is compared with.
 *
 * Because the local side is packed with `pnpm pack` and not with the publish tooling, a change in what the publish
 * tooling itself packs only shows up after a release: run this on main right after a release to compare what was
 * actually published with a fresh build.
 *
 * Usage (after `pnpm install` and `pnpm run build`):
 *
 *   node scripts/build-diff.js [--out <dir>] [--strict]
 *
 *   --out <dir>  Working directory for tarballs and the report (default: tmp/build-diff). Only the subdirectories
 *                that this script creates are removed before a run; the checkout, its parents and the home
 *                directory are refused.
 *   --strict     Exit with status 1 when any package differs or is not published on npm.
 *
 * Normalisation (applied to both sides, and listed in the report whenever it changed something):
 *
 * 1. package.json: the `version` field is removed, and so is `gitHead`, which the publish step adds to the published
 *    manifest and which always points at the release commit.
 * 2. package.json: the file is parsed and written back with two-space indentation, with the top-level keys and the
 *    keys inside the dependency fields sorted. `pnpm pack` and the publish step write those keys in a different
 *    order, which has no meaning for consumers. Nested objects such as `exports` or `repository` keep their order,
 *    because there the order can matter (the first matching export condition wins).
 * 3. package.json: a dependency on another package of this workspace is replaced by a placeholder when, on both
 *    sides, it points exactly at the version of that package on the same side (the local version, or the version
 *    on npm). Such a range only moves along with a release; any other change to it is still reported.
 * 4. CHANGELOG.md: release sections that exist on one side only are dropped, but only when the rest of the file is
 *    identical, i.e. when one side is the other side plus newer release notes at the top.
 * 5. The build timestamp that Style Dictionary writes into the header of generated token files
 *    ("Generated on <date> GMT", within the first ten lines) is replaced by a placeholder.
 *
 * Everything else is compared byte for byte. The report lists per package which files were added, removed or
 * changed, followed by a unified diff of the normalised trees. It is written to <out>/report/report.md, with one
 * <package>.diff file per package that differs, and is appended to the GitHub Actions job summary when available.
 */
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The only entries below --out that a run creates, and so the only ones it removes again.
const OWN_SUBDIRECTORIES = ['tarballs', 'registry', 'local', 'report', 'reflowed', 'extract-registry', 'extract-local'];
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const WORKSPACE_PLACEHOLDER = '<version of this workspace package>';
const RELEASE_HEADING = /^#{1,3} \[?v?\d+\.\d+\.\d+/;
const GENERATED_ON = /^(\s*(?:\*|\/\/) Generated on )[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const GENERATED_ON_PLACEHOLDER = '<build timestamp>';
const HEADER_LINES = 10;
// The job summary is limited to 1 MiB per step; keep well below that and point to the artifact for the rest.
const SUMMARY_DIFF_LIMIT = 60000;
const LONG_LINE = 1000;
const TEXT_EXTENSIONS = new Set(['.css', '.js', '.mjs', '.cjs', '.json', '.scss', '.less', '.html', '.svg', '.ts']);

const parseArgs = (argv) => {
  const options = { out: path.join('tmp', 'build-diff'), strict: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--strict') {
      options.strict = true;
    } else if (argv[i] === '--out' && i + 1 < argv.length) {
      options.out = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return options;
};

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const slugify = (name) => name.replace(/^@/, '').replace(/\//g, '__');

const listWorkspacePackages = (root) => {
  const output = run('pnpm', ['ls', '--recursive', '--depth', '-1', '--json'], root);
  return JSON.parse(output)
    .filter((pkg) => path.resolve(pkg.path) !== path.resolve(root))
    .map((pkg) => ({ name: pkg.name, version: pkg.version, dir: pkg.path, private: Boolean(pkg.private) }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

const singleTarball = (dir) => {
  const tarballs = fs.readdirSync(dir).filter((file) => file.endsWith('.tgz'));
  if (tarballs.length !== 1) {
    throw new Error(`Expected one tarball in ${dir}, found ${tarballs.length}`);
  }
  return path.join(dir, tarballs[0]);
};

const packLocal = (pkg, destination) => {
  fs.mkdirSync(destination, { recursive: true });
  run('pnpm', ['pack', '--pack-destination', path.resolve(destination)], pkg.dir);
  return singleTarball(destination);
};

const packPublished = (name, destination) => {
  fs.mkdirSync(destination, { recursive: true });
  const result = spawnSync(
    'npm',
    [
      'pack',
      `${name}@latest`,
      '--json',
      '--ignore-scripts',
      `--registry=${PUBLIC_REGISTRY}`,
      // A scoped registry setting would win over --registry, so override the scope as well.
      ...(name.startsWith('@') ? [`--${name.split('/')[0]}:registry=${PUBLIC_REGISTRY}`] : []),
      '--pack-destination',
      path.resolve(destination),
    ],
    { cwd: destination, encoding: 'utf8' },
  );
  if (result.status !== 0) {
    if (/E404|404 Not Found/.test(result.stderr)) {
      return null;
    }
    throw new Error(`npm pack ${name}@latest failed:\n${result.stderr}`);
  }
  const [info] = JSON.parse(result.stdout);
  return { tarball: singleTarball(destination), version: info.version };
};

// Tarballs should only hold regular files and directories. Anything else (a symlink in particular) would make the
// later reads and writes follow it out of the work directory, so stop before touching the extracted tree.
const assertPlainTree = (dir, tarball) => {
  const stat = fs.lstatSync(dir);
  if (stat.isDirectory()) {
    fs.readdirSync(dir).forEach((name) => assertPlainTree(path.join(dir, name), tarball));
  } else if (!stat.isFile()) {
    throw new Error(`${tarball} contains ${dir}, which is not a regular file or directory`);
  }
};

const extract = (tarball, destination) => {
  fs.mkdirSync(destination, { recursive: true });
  run('tar', ['-xzf', path.resolve(tarball), '-C', path.resolve(destination)]);
  const packageDir = path.join(destination, 'package');
  if (!fs.lstatSync(packageDir).isDirectory()) {
    throw new Error(`${tarball} does not contain a package directory`);
  }
  assertPlainTree(packageDir, tarball);
  return packageDir;
};

const listFiles = (dir, prefix = '') =>
  fs
    .readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) {
        return listFiles(dir, relative);
      }
      if (!entry.isFile()) {
        throw new Error(`${path.join(dir, relative)} is not a regular file or directory`);
      }
      return [relative];
    })
    .sort();

const normalizeManifest = (file, ownVersions) => {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { version, gitHead } = manifest;
  delete manifest.version;
  delete manifest.gitHead;
  DEPENDENCY_FIELDS.forEach((field) => {
    Object.keys(manifest[field] || {}).forEach((dependency) => {
      if (ownVersions.has(dependency) && manifest[field][dependency] === ownVersions.get(dependency)) {
        manifest[field][dependency] = WORKSPACE_PLACEHOLDER;
      }
    });
  });
  return { manifest, version, gitHead };
};

// Only keep the placeholder where both sides used it; otherwise show the real ranges again.
const restoreOneSidedPlaceholders = (left, right, leftOriginal, rightOriginal) => {
  DEPENDENCY_FIELDS.forEach((field) => {
    Object.keys(left[field] || {}).forEach((dependency) => {
      const rightValue = (right[field] || {})[dependency];
      if (left[field][dependency] === WORKSPACE_PLACEHOLDER && rightValue !== WORKSPACE_PLACEHOLDER) {
        left[field][dependency] = leftOriginal[field][dependency];
      }
    });
    Object.keys(right[field] || {}).forEach((dependency) => {
      const leftValue = (left[field] || {})[dependency];
      if (right[field][dependency] === WORKSPACE_PLACEHOLDER && leftValue !== WORKSPACE_PLACEHOLDER) {
        right[field][dependency] = rightOriginal[field][dependency];
      }
    });
  });
};

const sortObject = (object) =>
  Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, object[key]]),
  );

// Sort only the top-level keys and the keys inside the dependency fields; leave every other nested object as is.
const sortManifestKeys = (manifest) => {
  const sorted = sortObject(manifest);
  DEPENDENCY_FIELDS.forEach((field) => {
    if (sorted[field] && typeof sorted[field] === 'object' && !Array.isArray(sorted[field])) {
      sorted[field] = sortObject(sorted[field]);
    }
  });
  return sorted;
};

// Returns the number of replaced timestamps.
const normalizeTimestamps = (file) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let count = 0;
  lines.slice(0, HEADER_LINES).forEach((line, index) => {
    const match = GENERATED_ON.exec(line);
    if (match) {
      lines[index] = `${match[1]}${GENERATED_ON_PLACEHOLDER}`;
      count += 1;
    }
  });
  if (count > 0) {
    fs.writeFileSync(file, lines.join('\n'));
  }
  return count;
};

const splitChangelog = (text) => {
  const lines = text.split('\n');
  const starts = lines.flatMap((line, index) => (RELEASE_HEADING.test(line) ? [index] : []));
  if (starts.length === 0) {
    return { header: text, sections: [] };
  }
  const sections = starts.map((start, i) => lines.slice(start, starts[i + 1]).join('\n'));
  return { header: lines.slice(0, starts[0]).join('\n'), sections };
};

// Returns the release headings that were dropped, or null when the files differ in more than new releases.
const normalizeChangelogs = (registryFile, localFile) => {
  const registry = splitChangelog(fs.readFileSync(registryFile, 'utf8'));
  const local = splitChangelog(fs.readFileSync(localFile, 'utf8'));
  if (registry.header !== local.header) {
    return null;
  }
  const [longer, shorter, longerFile, side] =
    local.sections.length >= registry.sections.length
      ? [local, registry, localFile, 'local build']
      : [registry, local, registryFile, 'npm'];
  const extra = longer.sections.length - shorter.sections.length;
  const tail = longer.sections.slice(extra);
  if (extra === 0 || tail.length !== shorter.sections.length || tail.some((s, i) => s !== shorter.sections[i])) {
    return null;
  }
  fs.writeFileSync(longerFile, [longer.header, ...tail].join('\n'));
  return { side, headings: longer.sections.slice(0, extra).map((section) => section.split('\n')[0]) };
};

const sameFile = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));

const gitDiff = (cwd, left, right) => {
  const result = spawnSync(
    'git',
    ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', left, right],
    { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git diff failed:\n${result.stderr}`);
  }
  return result.stdout;
};

const isText = (file) => file === null || TEXT_EXTENSIONS.has(path.extname(file));

const hasLongLine = (file) =>
  file !== null &&
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .some((line) => line.length > LONG_LINE);

// Minified files are one long line, so a plain diff would show the whole file. For those, diff a copy that has a
// line break after every `;`, `{` and `}` instead. This only affects how the diff is shown, not what counts as a
// difference: files are always compared byte for byte.
const reflow = (cwd, file) => {
  if (file === null) {
    return null;
  }
  const target = path.posix.join('reflowed', file);
  fs.mkdirSync(path.join(cwd, path.dirname(target)), { recursive: true });
  fs.writeFileSync(path.join(cwd, target), fs.readFileSync(path.join(cwd, file), 'utf8').replace(/([;{}])/g, '$1\n'));
  return target;
};

const fileDiff = (cwd, left, right) => {
  const absolute = (file) => (file === null ? null : path.join(cwd, file));
  if (
    !isText(absolute(left)) ||
    !isText(absolute(right)) ||
    !(hasLongLine(absolute(left)) || hasLongLine(absolute(right)))
  ) {
    return gitDiff(cwd, left || '/dev/null', right || '/dev/null');
  }
  const note = `# ${left || right} is minified; shown with a line break after every ";", "{" and "}"\n`;
  return note + gitDiff(cwd, reflow(cwd, left) || '/dev/null', reflow(cwd, right) || '/dev/null');
};

const comparePackage = (pkg, published, workDir, ownVersions) => {
  const slug = slugify(pkg.name);
  const registryRoot = path.join(workDir, 'registry');
  const localRoot = path.join(workDir, 'local');
  fs.renameSync(extract(published.tarball, path.join(workDir, 'extract-registry')), path.join(registryRoot, slug));
  fs.renameSync(extract(pkg.tarball, path.join(workDir, 'extract-local')), path.join(localRoot, slug));
  fs.rmSync(path.join(workDir, 'extract-registry'), { recursive: true, force: true });
  fs.rmSync(path.join(workDir, 'extract-local'), { recursive: true, force: true });
  const registryDir = path.join(registryRoot, slug);
  const localDir = path.join(localRoot, slug);
  const notes = [];

  const registryManifestFile = path.join(registryDir, 'package.json');
  const localManifestFile = path.join(localDir, 'package.json');
  const registryOriginal = JSON.parse(fs.readFileSync(registryManifestFile, 'utf8'));
  const localOriginal = JSON.parse(fs.readFileSync(localManifestFile, 'utf8'));
  const registryManifest = normalizeManifest(registryManifestFile, ownVersions.registry);
  const localManifest = normalizeManifest(localManifestFile, ownVersions.local);
  restoreOneSidedPlaceholders(registryManifest.manifest, localManifest.manifest, registryOriginal, localOriginal);
  fs.writeFileSync(registryManifestFile, `${JSON.stringify(sortManifestKeys(registryManifest.manifest), null, 2)}\n`);
  fs.writeFileSync(localManifestFile, `${JSON.stringify(sortManifestKeys(localManifest.manifest), null, 2)}\n`);
  if (registryManifest.version !== localManifest.version) {
    notes.push(
      `package.json \`version\` ignored: ${registryManifest.version} on npm, ${localManifest.version} locally`,
    );
  }
  [registryManifest, localManifest].forEach((side, index) => {
    if (side.gitHead) {
      notes.push(`package.json \`gitHead\` ignored on ${index === 0 ? 'npm' : 'the local build'}: ${side.gitHead}`);
    }
  });

  const registryChangelog = path.join(registryDir, 'CHANGELOG.md');
  const localChangelog = path.join(localDir, 'CHANGELOG.md');
  if (
    fs.existsSync(registryChangelog) &&
    fs.existsSync(localChangelog) &&
    !sameFile(registryChangelog, localChangelog)
  ) {
    const dropped = normalizeChangelogs(registryChangelog, localChangelog);
    if (dropped) {
      notes.push(`CHANGELOG.md: release notes only in the ${dropped.side} ignored (${dropped.headings.join(', ')})`);
    }
  }

  const registryFiles = listFiles(registryDir);
  const localFiles = listFiles(localDir);
  const timestampFiles = localFiles.filter((file) => {
    if (!registryFiles.includes(file) || sameFile(path.join(registryDir, file), path.join(localDir, file))) {
      return false;
    }
    const replaced = normalizeTimestamps(path.join(registryDir, file)) + normalizeTimestamps(path.join(localDir, file));
    return replaced > 0;
  });
  if (timestampFiles.length > 0) {
    notes.push(`build timestamp in the file header ignored in ${timestampFiles.length} file(s)`);
  }
  const added = localFiles.filter((file) => !registryFiles.includes(file));
  const removed = registryFiles.filter((file) => !localFiles.includes(file));
  const changed = localFiles.filter(
    (file) => registryFiles.includes(file) && !sameFile(path.join(registryDir, file), path.join(localDir, file)),
  );
  const diff = [
    ...changed.map((file) =>
      fileDiff(workDir, path.posix.join('registry', slug, file), path.posix.join('local', slug, file)),
    ),
    ...added.map((file) => fileDiff(workDir, null, path.posix.join('local', slug, file))),
    ...removed.map((file) => fileDiff(workDir, path.posix.join('registry', slug, file), null)),
  ].join('');
  return { added, removed, changed, notes, diff };
};

// Escape a message for a workflow command, so a value from a package.json cannot start a command of its own.
const escapeWorkflowData = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

const fence = (text) => {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((ticks) => ticks.length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}diff\n${text}${text.endsWith('\n') ? '' : '\n'}${ticks}`;
};

const renderReport = (results, { summary }) => {
  const lines = [
    '## Build diff against npm',
    '',
    'Each public package as packed from this build, compared with the version on npm. Release metadata',
    '(`version`, `gitHead`, new changelog entries, build timestamps, key order in package.json) is normalised',
    'first; the rules are described in `scripts/build-diff.js`.',
    '',
  ];
  lines.push('| Package | npm (latest) | Local | Result |', '|---|---|---|---|');
  results.forEach((result) => {
    let status = 'identical';
    if (!result.published) {
      status = 'not published yet';
    } else if (result.differs) {
      const counts = [
        result.changed.length && `${result.changed.length} changed`,
        result.added.length && `${result.added.length} added`,
        result.removed.length && `${result.removed.length} removed`,
      ].filter(Boolean);
      status = `**differs** (${counts.join(', ')})`;
    }
    lines.push(`| \`${result.name}\` | ${result.publishedVersion || '-'} | ${result.version} | ${status} |`);
  });
  lines.push('');
  results.forEach((result) => {
    if (result.notes.length === 0 && !result.differs) {
      return;
    }
    lines.push(`### \`${result.name}\``, '');
    if (result.notes.length > 0) {
      lines.push('Normalised before comparing:', '');
      result.notes.forEach((note) => lines.push(`- ${note}`));
      lines.push('');
    }
    if (!result.differs) {
      return;
    }
    const fileList = [
      ...result.changed.map((file) => `- changed: \`${file}\``),
      ...result.added.map((file) => `- added: \`${file}\``),
      ...result.removed.map((file) => `- removed: \`${file}\``),
    ];
    lines.push(...fileList, '');
    if (summary && result.diff.length > SUMMARY_DIFF_LIMIT) {
      lines.push(
        `The diff is ${result.diff.length} characters long; see \`${slugify(result.name)}.diff\` in the artifact.`,
        '',
      );
    } else {
      lines.push(fence(result.diff), '');
    }
  });
  return `${lines.join('\n')}\n`;
};

// True when `dir` is `other` or one of its parents.
const containsOrEquals = (dir, other) => {
  const relative = path.relative(dir, other);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

const prepareWorkDir = (workDir, root) => {
  const refused = [root, os.homedir()].find((protectedDir) => containsOrEquals(workDir, path.resolve(protectedDir)));
  if (refused) {
    throw new Error(`Refusing --out ${workDir}: it is ${refused} or one of its parents`);
  }
  OWN_SUBDIRECTORIES.forEach((name) => fs.rmSync(path.join(workDir, name), { recursive: true, force: true }));
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  const root = process.cwd();
  const workDir = path.resolve(options.out);
  prepareWorkDir(workDir, root);
  const reportDir = path.join(workDir, 'report');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.mkdirSync(path.join(workDir, 'registry'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'local'), { recursive: true });

  const workspace = listWorkspacePackages(root);
  const publicPackages = workspace.filter((pkg) => !pkg.private);
  const ownVersions = { local: new Map(workspace.map((pkg) => [pkg.name, pkg.version])), registry: new Map() };

  const packed = publicPackages.map((pkg) => {
    const slug = slugify(pkg.name);
    const published = packPublished(pkg.name, path.join(workDir, 'tarballs', 'registry', slug));
    if (published) {
      ownVersions.registry.set(pkg.name, published.version);
    }
    const tarball = packLocal(pkg, path.join(workDir, 'tarballs', 'local', slug));
    return { ...pkg, tarball, published };
  });

  const results = packed.map((pkg) => {
    const base = { name: pkg.name, version: pkg.version, published: Boolean(pkg.published) };
    if (!pkg.published) {
      return { ...base, notes: [], differs: false, added: [], removed: [], changed: [], diff: '' };
    }
    const comparison = comparePackage(pkg, pkg.published, workDir, ownVersions);
    const differs = comparison.added.length + comparison.removed.length + comparison.changed.length > 0;
    if (differs) {
      fs.writeFileSync(path.join(reportDir, `${slugify(pkg.name)}.diff`), comparison.diff);
    }
    return { ...base, publishedVersion: pkg.published.version, ...comparison, differs };
  });

  fs.writeFileSync(path.join(reportDir, 'report.md'), renderReport(results, { summary: false }));
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderReport(results, { summary: true }));
  }

  const differing = results.filter((result) => result.differs || !result.published);
  results.forEach((result) => {
    let status = result.differs ? 'DIFFERS' : 'identical';
    if (!result.published) {
      status = 'not published yet';
    }
    process.stdout.write(`${result.name}: ${status}\n`);
  });
  // Workflow commands: GitHub Actions shows these as warning annotations on the run and the pull request, without
  // failing the job. Elsewhere they are plain output lines.
  differing.forEach((result) => {
    const reason = result.published ? 'differs from the version on npm' : 'is not published on npm';
    process.stdout.write(`::warning title=Build diff::${escapeWorkflowData(`${result.name} ${reason}`)}\n`);
  });
  process.stdout.write(`Report: ${path.join(reportDir, 'report.md')}\n`);
  if (options.strict && differing.length > 0) {
    process.exitCode = 1;
  }
};

main();
