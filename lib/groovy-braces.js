import { getIndentLength } from "./utils.js";

// Adds braces around the statement that follows an if condition or an else.
// The source is read token by token, so parentheses and braces found in strings, regular expressions
// and comments are ignored. When the end of the condition or of the statement is not certain, nothing is changed.

const OPENING = ["(", "[", "{"];
const CLOSING = [")", "]", "}"];
// Statements that are not wrapped automatically
const BLOCK_KEYWORDS = ["if", "else", "for", "while", "do", "switch", "try", "synchronized"];
// Keywords that can be followed by a slashy string, unlike an identifier: `return /regex/` but `total / count`
const KEYWORDS_BEFORE_VALUE = ["as", "assert", "case", "else", "in", "instanceof", "return", "throw"];
const OPERATOR_KEYWORDS = ["as", "in", "instanceof"];

/**
 * Returns the position just after the parenthesis closing the condition of the if statement starting a line
 * @param {string} text - Source starting at the line of the if
 * @return {number} - Position, or -1 when it can not be found
 */
export function findConditionEnd(text) {
    const start = /^\s*if\s*\(/.exec(text);
    if (!start) {
        return -1;
    }
    let level = 0;
    for (const token of tokenize(text, start[0].length - 1)) {
        level += levelChange(token);
        if (level === 0) {
            return token.text === ")" ? token.end : -1;
        }
    }
    return -1;
}

/**
 * Adds braces around the statement found after a position
 * @param {string[]} allLines - Source lines
 * @param {number} lineNumber - Index of the line of the if or else
 * @param {number} position - Position of the opening brace to add, from the start of this line
 * @return {string[]} - New lines, or the same lines when the statement can not be wrapped safely
 */
export function addBracesAroundStatement(allLines, lineNumber, position) {
    const text = allLines.slice(lineNumber).join("\n");
    const statement = findStatement(text, position);
    if (!statement) {
        return allLines;
    }
    const isOnSameLine = !text.slice(position, statement.start).includes("\n");
    const lineEnd = endOfLine(text, position);
    // Tags are replaced by a carriage return by rule ClosingBraceNotAlone, so the number of lines stays the same until then
    const indent = allLines[lineNumber].search(/\S/);
    const restOfLine = text.slice(position, lineEnd).trim();
    let openingBrace = " {";
    if (isOnSameLine) {
        openingBrace += `###NEWLINE:${indent + getIndentLength()}###`;
    } else if (restOfLine) {
        openingBrace += " "; // Comment after the condition
    }
    const newText =
        text.slice(0, position) +
        openingBrace +
        restOfLine +
        text.slice(lineEnd, Math.max(lineEnd, statement.lineEnd)) +
        `###NEWLINECLOSINGBRACE:${indent}###` +
        text.slice(statement.lineEnd);
    return [...allLines.slice(0, lineNumber), ...newText.split("\n")];
}

/**
 * Returns the position of the line comment ending a line of code
 * @param {string} line - Line of code
 * @return {number} - Position of the slashes, or -1 when there is no comment
 */
export function findLineComment(line) {
    for (const token of tokenize(line, 0)) {
        if (token.type === "comment" && token.text.startsWith("//")) {
            return token.start;
        }
    }
    return -1;
}

// First and last positions of the next statement. Returns null if it is a block, or if its end is not certain
function findStatement(text, position) {
    let start = -1;
    let level = 0;
    let previous = null; // Last token of the statement
    let isEnded = false;
    let lineEnd = -1; // Set when a carriage return may end the statement: the next token tells
    for (const token of tokenize(text, position)) {
        if (token.type === "comment") {
            if (start > -1 && level === 0 && token.text.includes("\n")) {
                return null;
            }
            continue;
        }
        if (token.type === "newline") {
            if (start > -1 && level === 0 && lineEnd === -1 && (isEnded || !isOperator(previous))) {
                lineEnd = token.start;
            }
            continue;
        }
        if (lineEnd > -1) {
            if (isEnded || !continuesPreviousLine(token)) {
                return token.text === "{" ? null : { start, lineEnd };
            }
            lineEnd = -1;
        }
        if (isEnded || token.text === "{" || (start === -1 && BLOCK_KEYWORDS.includes(token.text))) {
            return null;
        }
        if (level === 0 && (token.text === "else" || CLOSING.includes(token.text))) {
            return null;
        }
        if (level === 0 && token.text === ";") {
            if (start === -1) {
                return null;
            }
            isEnded = true;
            continue;
        }
        if (start === -1) {
            start = token.start;
        }
        level += levelChange(token);
        previous = token;
    }
    if (start === -1 || level > 0 || (lineEnd === -1 && !isEnded && isOperator(previous))) {
        return null;
    }
    return { start, lineEnd: lineEnd > -1 ? lineEnd : text.length };
}

function levelChange(token) {
    return OPENING.includes(token.text) ? 1 : CLOSING.includes(token.text) ? -1 : 0;
}

// Operator expecting something after it, so the statement goes on after a carriage return
function isOperator(token) {
    if (token.type === "word") {
        return OPERATOR_KEYWORDS.includes(token.text);
    }
    return token.type === "symbol" && ![...CLOSING, "++", "--"].includes(token.text);
}

// Tokens that can not start a statement. `+` and `-` can, and Groovy does not attach them to the previous line
function continuesPreviousLine(token) {
    return OPERATOR_KEYWORDS.includes(token.text) || (token.type === "symbol" && /^[.?:&|=<>*/%^,]$/.test(token.text)) || token.text === "!=";
}

// Reads the code tokens of a Groovy source from a position. Throws an error if a string or a comment is not closed
function* tokenize(text, position) {
    let previous = null;
    let pos = position;
    while (pos < text.length) {
        const token = readToken(text, pos, previous);
        pos = token.end;
        if (token.type === "space") {
            continue;
        }
        token.text = text.slice(token.start, token.end);
        if (!["newline", "comment"].includes(token.type)) {
            previous = token;
        }
        yield token;
    }
}

function readToken(text, start, previous) {
    const char = text[start];
    if (char === "\n") {
        return { type: "newline", start, end: start + 1 };
    }
    if (/\s/.test(char)) {
        return { type: "space", start, end: start + 1 };
    }
    if (text.startsWith("//", start)) {
        return { type: "comment", start, end: endOfLine(text, start) };
    }
    if (text.startsWith("/*", start)) {
        return { type: "comment", start, end: findClosing(text, start + 2, "*/") };
    }
    const string = readString(text, start, previous);
    if (string) {
        return string;
    }
    const word = /[\p{L}\p{N}_$]+/uy;
    word.lastIndex = start;
    if (word.test(text)) {
        return { type: "word", start, end: word.lastIndex };
    }
    const symbolLength = ["++", "--", "!="].some((symbol) => text.startsWith(symbol, start)) ? 2 : 1;
    return { type: "symbol", start, end: start + symbolLength };
}

function readString(text, start, previous) {
    for (const quote of ["'''", '"""', "'", '"']) {
        if (text.startsWith(quote, start)) {
            return { type: "string", start, end: findStringEnd(text, start + quote.length, quote) };
        }
    }
    if (canStartSlashyString(previous)) {
        if (text.startsWith("$/", start)) {
            return { type: "string", start, end: findStringEnd(text, start + 2, "/$") };
        }
        if (text[start] === "/") {
            return { type: "string", start, end: findStringEnd(text, start + 1, "/") };
        }
    }
    return null;
}

// Same rule as the Groovy lexer: after a value, a slash is a division
function canStartSlashyString(previous) {
    if (previous === null) {
        return true;
    }
    if (previous.type === "word") {
        return KEYWORDS_BEFORE_VALUE.includes(previous.text);
    }
    return previous.type === "symbol" && ![...CLOSING, "++", "--"].includes(previous.text);
}

function findStringEnd(text, start, quote) {
    const isEscaped = {
        "/": (pos) => text.startsWith("\\/", pos),
        "/$": (pos) => text.startsWith("$$", pos) || text.startsWith("$/", pos),
    }[quote];
    let pos = start;
    while (pos < text.length) {
        if (isEscaped ? isEscaped(pos) : text[pos] === "\\") {
            pos += 2;
        } else if (text.startsWith(quote, pos)) {
            return pos + quote.length;
        } else if (!quote.startsWith("'") && text.startsWith("${", pos)) {
            pos = findExpressionEnd(text, pos + 1);
        } else if (text[pos] === "\n" && ["'", '"'].includes(quote)) {
            break;
        } else {
            pos++;
        }
    }
    throw new Error("String not closed");
}

// End of the ${expression} of a string, which can contain other strings
function findExpressionEnd(text, start) {
    let level = 0;
    for (const token of tokenize(text, start)) {
        level += levelChange(token);
        if (level === 0) {
            return token.end;
        }
    }
    throw new Error("Expression not closed");
}

function findClosing(text, start, closing) {
    const pos = text.indexOf(closing, start);
    if (pos === -1) {
        throw new Error(`${closing} not found`);
    }
    return pos + closing.length;
}

function endOfLine(text, position) {
    const pos = text.indexOf("\n", position);
    return pos === -1 ? text.length : pos;
}
