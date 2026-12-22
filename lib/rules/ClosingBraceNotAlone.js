// Closing brace not alone
const rule = {
    scope: "file",
    isCodeNarcRule: false,
    range: {
        type: "function",
        func: (errLine, errItem) => {
            const closingBracePos = errLine.lastIndexOf("}");
            return {
                start: { line: errItem.line, character: closingBracePos },
                end: { line: errItem.line, character: closingBracePos + 1 },
            };
        },
    },
    fix: {
        type: "function",
        func: (allLines) => {
            // Tags can contain the indentation of the line to add
            const lines = allLines.flatMap((line) => {
                const [brace, indent, statement] = line.split(/###NEWLINE:(\d+)###/);
                return indent === undefined ? [line] : [brace, " ".repeat(Number(indent)) + statement];
            });
            const newFileLines = [];
            let prevLine = "";
            for (const line of lines) {
                const [newLine, indent] = line.split(/###NEWLINECLOSINGBRACE(?::(\d+))?###/);
                newFileLines.push(newLine);
                if (newLine !== line) {
                    const prevLineIndent = indent === undefined ? prevLine.search(/\S/) : Number(indent);
                    const closingBraceLine = prevLineIndent > -1 ? " ".repeat(prevLineIndent) + "}" : "}";
                    newFileLines.push(closingBraceLine);
                    prevLine = closingBraceLine;
                } else {
                    prevLine = newLine;
                }
            }
            return newFileLines;
        },
    },
    tests: [
        {
            sourceBefore: `
if (a == 1) {
    whatever()###NEWLINECLOSINGBRACE###
`,
            sourceAfter: `
if (a == 1) {
    whatever()
}
`,
        },
    ],
};

export { rule };
