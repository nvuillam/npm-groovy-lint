// Braces for if else

import { moveOpeningBracket, findRangeBetweenStrings } from "../utils.js";

const rule = {
    scope: "file",
    unitary: true,
    range: {
        type: "function",
        func: (_errLine, errItem, _evaluatedVars, allLines) => {
            return findRangeBetweenStrings(allLines, errItem, "if", "{");
        },
    },
    fix: {
        label: "Move opening brace on the same line",
        type: "function",
        func: (allLines, variables) => {
            return moveOpeningBracket(allLines, variables);
        },
    },
    tests: [
        {
            sourceBefore: `
if (true)
{
    def a = 1
}
`,
            sourceAfter: `
if (true) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
if (true)
{    def a = 1
}
`,
            sourceAfter: `
if (true) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
if (true &&
    true &&
    true )
{
    def a = 1
}
`,
            sourceAfter: `
if (true &&
    true &&
    true ) {
    def a = 1
}
`,
        },
        {
            sourceBefore: `
if (a == 'http://b')
{
    def c = 1
}
`,
            sourceAfter: `
if (a == 'http://b') {
    def c = 1
}
`,
        },
        {
            sourceBefore: `
def a = 1
if (list.any { it } &&
    b)
{
    def c = 1
}
`,
            sourceAfter: `
def a = 1
if (list.any { it } &&
    b)
{
    def c = 1
}
`,
        },
    ],
};

export { rule };
