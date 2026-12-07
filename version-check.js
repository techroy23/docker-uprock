#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function writeResult(status, currentVersion, latestVersion, updateAvailable, reason) {
  const result = {
    event: 'UPROCK_VERSION_CHECK',
    status,
    currentVersion: currentVersion || null,
    latestVersion: latestVersion || null,
    updateAvailable,
    mode: 'check_only',
  };

  if (reason) {
    result.reason = reason;
  }

  console.log(JSON.stringify(result));
}

function main() {
  let currentVersion;
  let globalModulesPath;

  try {
    globalModulesPath = execFileSync('npm', ['root', '--global'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    const activePrefixLink = process.env.UPROCK_ACTIVE_PREFIX_LINK;
    if (activePrefixLink) {
      const activePrefixPath = fs.realpathSync(activePrefixLink);
      const activePackagePath = path.join(activePrefixPath, 'lib', 'node_modules', 'uprock', 'package.json');
      currentVersion = require(activePackagePath).version;
    } else {
      currentVersion = require(path.join(globalModulesPath, 'uprock', 'package.json')).version;
    }
  } catch {
    writeResult('unavailable', null, null, null, 'installed_version_unavailable');
    return;
  }

  try {
    const npmPackagePath = path.join(globalModulesPath, 'npm');
    const semverPath = require.resolve('semver', { paths: [npmPackagePath] });
    const semver = require(semverPath);
    const latestVersionOutput = execFileSync('npm', ['view', 'uprock', 'version', '--json'], {
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const latestVersion = JSON.parse(latestVersionOutput);

    if (typeof latestVersion !== 'string'
      || !semver.valid(currentVersion)
      || !semver.valid(latestVersion)) {
      writeResult('unavailable', currentVersion, null, null, 'invalid_version_metadata');
      return;
    }

    const updateAvailable = semver.gt(latestVersion, currentVersion);
    writeResult(
      updateAvailable ? 'update_available' : 'up_to_date',
      currentVersion,
      latestVersion,
      updateAvailable,
    );
  } catch {
    writeResult('unavailable', currentVersion, null, null, 'registry_check_failed');
  }
}

main();
