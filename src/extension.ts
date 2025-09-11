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
		backgroundColor: 'rgba(255, 0, 0, 0.07)',
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
		isWholeLine: true
	});

	const movedToHeapDecorationType = vscode.window.createTextEditorDecorationType({
		after: {
			contentText: ' 📦 moved to heap',
			color: '#f44336',
			fontStyle: 'italic',
			margin: '0 0 0 1em'
		},
		backgroundColor: 'rgba(244, 67, 54, 0.3)',
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
		isWholeLine: true
	});

	const documentAnalysisData = new Map<string, {
		escapes: Map<number, { variables: string[] }>,
		moved: Map<number, { variables: string[] }>,
		lastAnalyzedContent: string
	}>();

	let currentlyEditingLine: number | null = null;
	let hideDecorationsTimeout: NodeJS.Timeout | null = null;

	function applyDecorationsWithFilter(editor: vscode.TextEditor, lineToHide: number | null = null) {
		const filePath = editor.document.uri.fsPath;
		const analysisData = documentAnalysisData.get(filePath);

		if (!analysisData || analysisData.lastAnalyzedContent !== editor.document.getText()) {
			editor.setDecorations(escapeDecorationType, []);
			editor.setDecorations(movedToHeapDecorationType, []);
			//outputChannel.appendLine(`Clearing decorations: Analysis stale or no data for ${filePath}`);
			return;
		}

		const escapeDecorations: vscode.DecorationOptions[] = [];
		const movedDecorations: vscode.DecorationOptions[] = [];

		analysisData.escapes.forEach((data, lineNum) => {
			if (lineNum >= 0 && lineNum < editor.document.lineCount && lineNum !== lineToHide) {
				const fullLineText = editor.document.lineAt(lineNum).text;
				const startCol = 0;
				const range = new vscode.Range(
					lineNum,
					startCol,
					lineNum,
					fullLineText.length
				);
				escapeDecorations.push({
					range,
					hoverMessage: `**Escape Analysis**\n\n**Escapes to heap:** ${data.variables.join(', ')}\n\nThese allocations will be on the heap instead of the stack.`
				});
				//outputChannel.appendLine(`Decorating escape at line ${lineNum + 1}`);
			} else {
				//outputChannel.appendLine(`Skipped decorating escape at line ${lineNum + 1} (invalid or hidden)`);
			}
		});

		analysisData.moved.forEach((data, lineNum) => {
			if (lineNum >= 0 && lineNum < editor.document.lineCount && lineNum !== lineToHide) {
				const fullLineText = editor.document.lineAt(lineNum).text;
				const startCol = 0;
				const range = new vscode.Range(
					lineNum,
					startCol,
					lineNum,
					fullLineText.length
				);
				movedDecorations.push({
					range,
					hoverMessage: `**Escape Analysis**\n\n**Moved to heap:** ${data.variables.join(', ')}\n\nThese variables are moved from stack to heap.`
				});
				//outputChannel.appendLine(`Decorating moved at line ${lineNum + 1}`);
			} else {
				//outputChannel.appendLine(`Skipped decorating moved at line ${lineNum + 1} (invalid or hidden)`);
			}
		});

		editor.setDecorations(escapeDecorationType, escapeDecorations);
		editor.setDecorations(movedToHeapDecorationType, movedDecorations);
		//outputChannel.appendLine(`Applying ${escapeDecorations.length} escape decorations and ${movedDecorations.length} moved decorations`);
	}

	async function analyzeGoFile(document: vscode.TextDocument) {
		if (document.languageId !== 'go') {
			return;
		}

		const filePath = document.uri.fsPath;
		const fileName = path.basename(filePath);

		//outputChannel.appendLine(`Analyzing ${filePath}...`);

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
					//outputChannel.appendLine(`Error reading temp file: ${err}`);
				}
			} else {
				output = stderr || stdout;
			}

			try {
				if (fs.existsSync(tempBinaryFile)) {
					fs.unlinkSync(tempBinaryFile);
				}
			} catch (err) { }

			//outputChannel.appendLine(`Raw output:\n${output}`);

			const lines = output.split('\n');

			const lineInfo = new Map<number, {
				escapes: Set<string>,
				moved: Set<string>,
				lineText: string
			}>();

			const absolutePath = path.resolve(filePath);
			const baseFileName = path.basename(filePath);

			//outputChannel.appendLine(`Looking for escape analysis in: ${baseFileName}`);
			//outputChannel.appendLine(`Full path: ${absolutePath}`);

			for (const line of lines) {
				let isCurrentFile = false;

				if (line.includes(`/${baseFileName}:`) || line.includes(`\\${baseFileName}:`)) {
					isCurrentFile = true;
				} else if (line.includes(`${baseFileName}:`)) {
					isCurrentFile = true;
				}

				if (!isCurrentFile) {
					continue;
				}

				if (line.includes('escapes to heap')) {
					//outputChannel.appendLine(`Found escape at line (line): ${line}`);
					const match = line.match(/:(\d+):(\d+):\s*(.+?)\s+escapes to heap/);
					if (match) {
						//outputChannel.appendLine(`Regex match: ${match}`);
						const lineNum = parseInt(match[1]) - 1;
						let variable = match[3].trim();

						//outputChannel.appendLine(`Found escape at line ${lineNum + 1}: ${variable}`);

						if (lineNum >= 0 && lineNum < document.lineCount) {
							//outputChannel.appendLine(`Mapping to document line ${lineNum + 1}`);
							if (!lineInfo.has(lineNum)) {
								lineInfo.set(lineNum, {
									escapes: new Set(),
									moved: new Set(),
									lineText: document.lineAt(lineNum).text
								});
								//outputChannel.appendLine(`Initialized line info for line ${lineNum + 1}`);
							}
							lineInfo.get(lineNum)!.escapes.add(variable);
						} else {
							//outputChannel.appendLine(`Line number ${lineNum + 1} out of range for document with ${document.lineCount} lines`);
						}
					} else {
						//outputChannel.appendLine(`No regex match found for line: ${line}`);
					}
				}

				if (line.includes('moved to heap')) {
					const match = line.match(/:(\d+):(\d+):\s*(.+?)\s+moved to heap/);
					if (match) {
						const lineNum = parseInt(match[1]) - 1;
						let variable = match[3].trim();

						//outputChannel.appendLine(`Found moved at line ${lineNum + 1}: ${variable}`);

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
			}

			const escapes = new Map<number, { variables: string[] }>();
			const moved = new Map<number, { variables: string[] }>();

			lineInfo.forEach((info, lineNum) => {
				const trimmedText = info.lineText.trim();
				if (!trimmedText || trimmedText === '{' || trimmedText === '}') {
					return;
				}

				if (info.moved.size > 0) {
					moved.set(lineNum, {
						variables: Array.from(info.moved)
					});
				} else if (info.escapes.size > 0) {
					escapes.set(lineNum, {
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
				//outputChannel.appendLine(`Analyzed: ${escapes.size} escapes, ${moved.size} moved`);
			}

			//outputChannel.show(false);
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