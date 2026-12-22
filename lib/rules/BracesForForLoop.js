// Braces for for loop

import { getVariable, moveOpeningBracket, findRangeBetweenStrings } from "../utils.js";

const rule = {
    scope: "file",
    unitary: true,
    range: {
        type: "function",
        func: (_errLine, errItem, _evaluatedVars, allLines) => {
            return findRangeBetweenStrings(allLines, errItem, "for", "{");
        },
    },
    fix: {
        label: "Move opening brace on the same line",
        type: "function",
        func: (allLines, variables) => {
            const lineNumber = getVariable(variables, "lineNb", { mandatory: true });
            if (!allLines[lineNumber].includes("{")) {
                return moveOpeningBracket(allLines, variables);
            }
            return allLines;
        },
    },
    tests: [
        {
            sourceBefore: `
for (int i = 0; i < toto.length ; i++)
{
    def a = 1
}
`,
            sourceAfter: `
for (int i = 0; i < toto.length ; i++) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
for (int i = 0; i < toto.length ; i++)
{    def a = 1
}
`,
            sourceAfter: `
for (int i = 0; i < toto.length ; i++) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
for (int i = 0; i < toto.length ; i++) {
    def a = 1
}
`,
            sourceAfter: `
for (int i = 0; i < toto.length ; i++) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
def a = 1
for (x in
    list.findAll { it })
{
    def c = 1
}
`,
            sourceAfter: `
def a = 1
for (x in
    list.findAll { it })
{
    def c = 1
}
`,
        },
    ],
};

export { rule };
