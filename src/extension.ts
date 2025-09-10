import * as vscode from 'vscode';
import * as child_process from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

export function activate(context: vscode.ExtensionContext) {
	const outputChannel = vscode.window.createOutputChannel("Go Escape Analysis");

	const escapeDecorationType = vscode.window.createTextEditorDecorationType({
		after: {
			contentText: ' 🔺 escapes to heap',
			color: '#ff9800',
			fontStyle: 'italic',
			margin: '0 0 0 1em'
		},
		backgroundColor: 'rgba(255, 152, 0, 0.1)',
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
	});

	const movedToHeapDecorationType = vscode.window.createTextEditorDecorationType({
		after: {
			contentText: ' 📦 moved to heap',
			color: '#f44336',
			fontStyle: 'italic',
			margin: '0 0 0 1em'
		},
		backgroundColor: 'rgba(244, 67, 54, 0.1)',
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
	});

	const documentAnalysisData = new Map<string, {
		escapes: Map<string, { line: number, col: number, variables: string[] }>,
		moved: Map<string, { line: number, col: number, variables: string[] }>,
		lastAnalyzedContent: string
	}>();

	let currentlyEditingLine: number | null = null;
	let hideDecorationsTimeout: NodeJS.Timeout | null = null;

	function findMatchingLine(document: vscode.TextDocument, originalLine: string, startLine: number): number | null {
		if (startLine < document.lineCount) {
			const currentLineText = document.lineAt(startLine).text.trim();
			if (currentLineText === originalLine.trim()) {
				return startLine;
			}
		}

		const searchRange = 10;
		for (let offset = 1; offset <= searchRange; offset++) {
			if (startLine - offset >= 0) {
				const lineText = document.lineAt(startLine - offset).text.trim();
				if (lineText === originalLine.trim()) {
					return startLine - offset;
				}
			}
			if (startLine + offset < document.lineCount) {
				const lineText = document.lineAt(startLine + offset).text.trim();
				if (lineText === originalLine.trim()) {
					return startLine + offset;
				}
			}
		}
		return null;
	}

	function applyDecorationsWithFilter(editor: vscode.TextEditor, lineToHide: number | null = null) {
		const filePath = editor.document.uri.fsPath;
		const analysisData = documentAnalysisData.get(filePath);

		if (!analysisData) return;

		const escapeDecorations: vscode.DecorationOptions[] = [];
		const movedDecorations: vscode.DecorationOptions[] = [];

		analysisData.escapes.forEach((data, lineKey) => {
			const lineNum = findMatchingLine(editor.document, lineKey, data.line);
			if (lineNum !== null && lineNum !== lineToHide) {
				const fullLineText = editor.document.lineAt(lineNum).text;
				const startOfCode = fullLineText.search(/\S/);
				const range = new vscode.Range(
					lineNum,
					startOfCode >= 0 ? startOfCode : 0,
					lineNum,
					fullLineText.length
				);
				escapeDecorations.push({
					range,
					hoverMessage: `**Escape Analysis**\n\n**Escapes to heap:** ${data.variables.join(', ')}\n\nThese allocations will be on the heap instead of the stack.`
				});
			}
		});

		analysisData.moved.forEach((data, lineKey) => {
			const lineNum = findMatchingLine(editor.document, lineKey, data.line);
			if (lineNum !== null && lineNum !== lineToHide) {
				const fullLineText = editor.document.lineAt(lineNum).text;
				const startOfCode = fullLineText.search(/\S/);
				const range = new vscode.Range(
					lineNum,
					startOfCode >= 0 ? startOfCode : 0,
					lineNum,
					fullLineText.length
				);
				movedDecorations.push({
					range,
					hoverMessage: `**Escape Analysis**\n\n**Moved to heap:** ${data.variables.join(', ')}\n\nThese variables are moved from stack to heap.`
				});
			}
		});

		editor.setDecorations(escapeDecorationType, escapeDecorations);
		editor.setDecorations(movedToHeapDecorationType, movedDecorations);
	}

	async function analyzeGoFile(document: vscode.TextDocument) {
		if (document.languageId !== 'go') {
			return;
		}

		const filePath = document.uri.fsPath;
		const fileName = path.basename(filePath);

		outputChannel.appendLine(`Analyzing ${filePath}...`);

		const editor = vscode.window.activeTextEditor;
		if (editor && editor.document === document) {
			editor.setDecorations(escapeDecorationType, []);
			editor.setDecorations(movedToHeapDecorationType, []);
		}

		const tempDir = os.tmpdir();
		const tempOutputFile = path.join(tempDir, `go-escape-${Date.now()}.txt`);
		const tempBinaryFile = path.join(tempDir, `go-build-${Date.now()}.exe`);

		const execCommand = os.platform() === 'win32'
			? `go build -gcflags="-m=2" -o "${tempBinaryFile}" "${filePath}" 2> "${tempOutputFile}"`
			: `go build -gcflags="-m=2" -o "${tempBinaryFile}" "${filePath}" 2>&1`;

		const shellOption = os.platform() === 'win32' ? 'cmd.exe' : '/bin/sh';

		child_process.exec(execCommand, {
			shell: shellOption,
			cwd: path.dirname(filePath)
		}, (error: child_process.ExecException | null, stdout: string, stderr: string) => {
			let output = '';

			if (os.platform() === 'win32') {
				try {
					if (fs.existsSync(tempOutputFile)) {
						output = fs.readFileSync(tempOutputFile, 'utf-8');
						fs.unlinkSync(tempOutputFile);
					}
				} catch (err) {
					outputChannel.appendLine(`Error reading temp file: ${err}`);
				}
			} else {
				output = stderr || stdout;
			}

			try {
				if (fs.existsSync(tempBinaryFile)) {
					fs.unlinkSync(tempBinaryFile);
				}
			} catch (err) { }

			outputChannel.appendLine(`Raw output:\n${output}`);

			const lines = output.split('\n');

			const lineInfo = new Map<number, {
				escapes: Set<string>,
				moved: Set<string>,
				lineText: string
			}>();

			const absolutePath = path.resolve(filePath);
			const baseFileName = path.basename(filePath);

			outputChannel.appendLine(`Looking for escape analysis in: ${baseFileName}`);
			outputChannel.appendLine(`Full path: ${absolutePath}`);

			for (const line of lines) {
				let isCurrentFile = false;

				if (line.includes(`./${baseFileName}:`) || line.includes(`.\\${baseFileName}:`)) {
					isCurrentFile = true;
				} else if (line.includes(`${baseFileName}:`)) {
					const fileIndex = line.indexOf(baseFileName);
					if (fileIndex === 0 || line[fileIndex - 1] === '/' || line[fileIndex - 1] === '\\') {
						isCurrentFile = true;
					}
				}

				if (!isCurrentFile) {
					continue;
				}

				const escapeMatch = line.match(/[^:]*\.go:(\d+):(\d+):\s*(.+?)\s+escapes to heap/);
				if (escapeMatch) {
					const lineNum = parseInt(escapeMatch[1]) - 1;
					const variable = escapeMatch[3].trim();

					if (lineNum >= 0 && lineNum < document.lineCount) {
						if (!lineInfo.has(lineNum)) {
							lineInfo.set(lineNum, {
								escapes: new Set(),
								moved: new Set(),
								lineText: document.lineAt(lineNum).text
							});
						}
						lineInfo.get(lineNum)!.escapes.add(variable);
					}
				}

				const movedMatch = line.match(/[^:]*\.go:(\d+):(\d+):\s*(.+?)\s+moved to heap/);
				if (movedMatch) {
					const lineNum = parseInt(movedMatch[1]) - 1;
					const variable = movedMatch[3].trim();

					if (lineNum >= 0 && lineNum < document.lineCount) {
						if (!lineInfo.has(lineNum)) {
							lineInfo.set(lineNum, {
								escapes: new Set(),
								moved: new Set(),
								lineText: document.lineAt(lineNum).text
							});
						}
						lineInfo.get(lineNum)!.moved.add(variable);
					}
				}
			}

			const escapes = new Map<string, { line: number, col: number, variables: string[] }>();
			const moved = new Map<string, { line: number, col: number, variables: string[] }>();

			lineInfo.forEach((info, lineNum) => {
				const lineKey = info.lineText.trim();
				if (!lineKey || lineKey === '{' || lineKey === '}') {
					return;
				}

				if (info.moved.size > 0) {
					moved.set(lineKey, {
						line: lineNum,
						col: 0,
						variables: Array.from(info.moved)
					});
				} else if (info.escapes.size > 0) {
					escapes.set(lineKey, {
						line: lineNum,
						col: 0,
						variables: Array.from(info.escapes)
					});
				}
			});

			documentAnalysisData.set(filePath, {
				escapes,
				moved,
				lastAnalyzedContent: document.getText()
			});

			if (editor && editor.document === document) {
				applyDecorationsWithFilter(editor, currentlyEditingLine);
				outputChannel.appendLine(`Applied decorations: ${escapes.size} escapes, ${moved.size} moved`);
			}

			outputChannel.show(false);
		});
	}

	context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(async document => {
		await analyzeGoFile(document);
	}));

	context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
		if (editor && editor.document.languageId === 'go') {
			applyDecorationsWithFilter(editor, null);
		}
	}));

	context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(event => {
		const editor = event.textEditor;
		if (editor.document.languageId !== 'go') return;

		const cursorLine = editor.selection.active.line;

		if (cursorLine !== currentlyEditingLine) {
			currentlyEditingLine = cursorLine;
			applyDecorationsWithFilter(editor, cursorLine);
		}
	}));

	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.languageId !== 'go') return;

		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document !== event.document) return;

		if (hideDecorationsTimeout) {
			clearTimeout(hideDecorationsTimeout);
		}

		const cursorLine = editor.selection.active.line;
		currentlyEditingLine = cursorLine;
		applyDecorationsWithFilter(editor, cursorLine);

		hideDecorationsTimeout = setTimeout(() => {
			currentlyEditingLine = null;
			applyDecorationsWithFilter(editor, null);
		}, 1000);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('go-escape-analysis.analyze', () => {
		const editor = vscode.window.activeTextEditor;
		if (editor && editor.document.languageId === 'go') {
			analyzeGoFile(editor.document);
		} else {
			vscode.window.showInformationMessage('Please open a Go file to analyze');
		}
	}));

	context.subscriptions.push({
		dispose() {
			escapeDecorationType.dispose();
			movedToHeapDecorationType.dispose();
		}
	});
}

export function deactivate() { }