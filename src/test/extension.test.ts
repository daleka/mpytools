import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import { prepareFirmwareVersion, readFirmwareVersion, saveFirmwareSnapshot } from '../projectBuild';
import {
	findExecutableOnPath,
	findMpyCrossArchiveVersion,
	findMpyCrossPackageRootsNearLauncher,
	listCompatibleNativeMpyCrossCandidates,
	listNativeMpyCrossCandidates,
	parseMpyCrossBytecodeVersion
} from '../mpyCross';
// import * as myExtension from '../../extension';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	test('Reads a generated firmware version', () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpytools-version-'));
		try {
			const versionFile = path.join(temporaryRoot, 'fw_version.py');
			fs.writeFileSync(versionFile, "FW_VERSION = 'v1.0.1-alpha.1+s12345678'\n", 'utf-8');
			assert.strictEqual(readFirmwareVersion(versionFile), 'v1.0.1-alpha.1+s12345678');
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});

	test('Compile and Run uses the project release policy only when enabled and a decision is needed', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mpytools-release-'));
		const log = vscode.window.createOutputChannel('MPyTools release policy test');
		try {
			const configPath = path.join(root, '.mpytools.json');
			const config = { enabled: true, generator: 'generator.py', output: 'version.py' };
			const generatedFile = path.join(root, config.output);
			const trace = path.join(root, 'args.jsonl');
			fs.writeFileSync(path.join(root, config.generator), [
				'import argparse, json, pathlib',
				'p = argparse.ArgumentParser()',
				'p.add_argument("--output", required=True, type=pathlib.Path)',
				'p.add_argument("--plan-json", action="store_true")',
				'p.add_argument("--bump", choices=["major", "minor", "patch"])',
				'a = p.parse_args()',
				'with open("args.jsonl", "a") as f: print(json.dumps([a.plan_json, a.bump]), file=f)',
				'if a.plan_json:',
				'    print(json.dumps({"requires_release_type": not a.output.exists(), "current_version": "1.2.25"}))',
				'elif not a.output.exists():',
				'    a.output.write_text("FW_VERSION = \'1.3.0\'")'
			].join('\n'));
			fs.writeFileSync(configPath, JSON.stringify({ versioning: { ...config, releasePolicy: 'semver-v1' } }));
			await assert.rejects(prepareFirmwareVersion(root, log, async () => undefined), vscode.CancellationError);
			assert.ok(!fs.existsSync(generatedFile));
			const result = await prepareFirmwareVersion(root, log, async current => {
				assert.strictEqual(current, '1.2.25');
				return 'minor';
			});
			assert.strictEqual(result?.version, '1.3.0');
			const unexpectedPrompt = async (): Promise<never> => assert.fail('Unexpected release prompt');
			await prepareFirmwareVersion(root, log, unexpectedPrompt);
			fs.writeFileSync(configPath, JSON.stringify({ versioning: config }));
			await prepareFirmwareVersion(root, log, unexpectedPrompt);
			assert.deepStrictEqual(fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)), [
				[true, null], [true, null], [false, 'minor'], [true, null], [false, null], [false, null]
			]);
		} finally {
			log.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	test('Stores one local snapshot per firmware version', () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpytools-snapshot-'));
		try {
			const sourceRoot = path.join(temporaryRoot, 'src');
			const versionFile = path.join(sourceRoot, 'generated', 'fw_version.py');
			fs.mkdirSync(path.dirname(versionFile), { recursive: true });
			fs.writeFileSync(versionFile, "FW_VERSION = 'v1.0.1-alpha.1+s12345678'\n", 'utf-8');
			fs.writeFileSync(path.join(sourceRoot, 'main.py'), 'print(1)\n', 'utf-8');

			const prepared = {
				version: 'v1.0.1-alpha.1+s12345678',
				versionFilePath: versionFile,
				snapshotDirectory: path.join(temporaryRoot, '.save', 'mpytools-builds'),
				autoSnapshot: true
			};
			const first = saveFirmwareSnapshot(temporaryRoot, prepared);
			const second = saveFirmwareSnapshot(temporaryRoot, prepared);

			assert.strictEqual(first?.created, true);
			assert.strictEqual(second?.created, false);
			assert.ok(first && fs.existsSync(path.join(first.path, 'src', 'main.py')));
			assert.ok(first && fs.existsSync(path.join(first.path, 'build-info.json')));
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});

	test('Finds a Windows mpy-cross launcher on PATH', () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpytools-path-'));
		try {
			const launcher = path.join(temporaryRoot, 'mpy-cross.EXE');
			fs.writeFileSync(launcher, '');
			assert.strictEqual(
				findExecutableOnPath('mpy-cross', temporaryRoot, 'win32', '.EXE'),
				fs.realpathSync.native(launcher)
			);
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});

	test('Finds native mpy-cross binaries beside a pip launcher', () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpytools-native-'));
		try {
			const scriptsRoot = path.join(temporaryRoot, 'Python313', 'Scripts');
			const packageRoot = path.join(temporaryRoot, 'Python313', 'Lib', 'site-packages', 'mpy_cross');
			const archiveRoot = path.join(packageRoot, 'archive', 'v1.23.0');
			const binaryName = process.platform === 'win32' ? 'mpy-cross.exe' : 'mpy-cross';
			const launcher = path.join(scriptsRoot, binaryName);
			const currentBinary = path.join(packageRoot, binaryName);
			const archivedBinary = path.join(archiveRoot, binaryName);
			const versionsFile = path.join(packageRoot, 'versions.py');
			fs.mkdirSync(scriptsRoot, { recursive: true });
			fs.mkdirSync(archiveRoot, { recursive: true });
			fs.writeFileSync(launcher, '');
			fs.writeFileSync(currentBinary, '');
			fs.writeFileSync(archivedBinary, '');
			fs.writeFileSync(versionsFile, '__versions__ = [("v1.23.0", "6.3")]\n');

			assert.deepStrictEqual(findMpyCrossPackageRootsNearLauncher(launcher), [packageRoot]);
			assert.deepStrictEqual(listNativeMpyCrossCandidates(packageRoot), [currentBinary, archivedBinary]);
			assert.deepStrictEqual(
				listCompatibleNativeMpyCrossCandidates(packageRoot, 6.3),
				[currentBinary, archivedBinary]
			);
			assert.strictEqual(findMpyCrossArchiveVersion(packageRoot, 6.3), 'v1.23.0');
			assert.strictEqual(findMpyCrossArchiveVersion(packageRoot, 6.2), undefined);
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});

	test('Reads the emitted bytecode version from mpy-cross output', () => {
		assert.strictEqual(
			parseMpyCrossBytecodeVersion('MicroPython v1.24.1; mpy-cross emitting mpy v6.3'),
			'6.3'
		);
		assert.strictEqual(parseMpyCrossBytecodeVersion('unexpected output'), undefined);
	});
});
