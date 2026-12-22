// Missing if braces

// nvuillam: Fix not always working, especially when embedded missing If statements ...
//   let's let people correct that manually for now :)

import { addBracesAroundStatement, findConditionEnd } from "../groovy-braces.js";
import { getStringRange, getVariable } from "../utils.js";

const rule = {
    scope: "file",
    unitary: true,
    triggers: ["ClosingBraceNotAlone"],
    triggersAgainAfterFix: ["Indentation", "IndentationClosingBraces", "IndentationComments"],
    range: {
        type: "function",
        func: (errLine, errItem) => {
            return getStringRange(errLine, "if", errItem);
        },
    },
    fix: {
        label: "Add if statement braces",
        type: "function",
        func: (allLines, variables) => {
            const lineNumber = getVariable(variables, "lineNb", { mandatory: true });
            const line = allLines[lineNumber];
            // Check we are on the correct line to correct, if not trigger error
            if (!line.includes("if")) {
                throw new Error('Line does not contain "if" :' + line);
            }
            if (line.includes("{")) {
                throw new Error("Line already has an opening brace :" + line);
            }
            const conditionEnd = findConditionEnd(allLines.slice(lineNumber).join("\n"));
            // An if written on a single line with its statement is left as it is
            if (conditionEnd === -1 || (conditionEnd <= line.length && line.slice(conditionEnd).trim() !== "")) {
                return allLines;
            }
            return addBracesAroundStatement(allLines, lineNumber, conditionEnd);
        },
    },
    tests: [
        {
            sourceBefore: `
if (a == 1)
    whatever()
`,
            sourceAfter: `
if (a == 1) {
    whatever()
}
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (new File(sfdxWorkingDir + '/.sfdx').exists() && this.promptForReloadMetadatas == true )
    doRetrieve = Utils.userPromptOkCancel('Metadatas already existing in local project.\\nDo you want to fetch them again ? (if you don\\'t know, input N)', 5)
else
    doRetrieve = true
`,
            sourceAfter: `
if (new File(sfdxWorkingDir + '/.sfdx').exists() && this.promptForReloadMetadatas == true ) {
    doRetrieve = Utils.userPromptOkCancel('Metadatas already existing in local project.\\nDo you want to fetch them again ? (if you don\\'t know, input N)', 5)
}
else
    doRetrieve = true
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (allowCreation==true) {
    String scratchOrgSlctn ;
    if (this.scratchOrgUserEmail == null) 
        scratchOrgSlctn = Utils.userInputSelect('User input','Please select a scratch org number , or 0 to create a new scratch org : ',orgsChoiceList, 5);
    if (scratchOrgSlctn != null && scratchOrgSlctn != '' &&
        orgsChoiceMap[scratchOrgSlctn] != null && orgsChoiceMap[scratchOrgSlctn].alias != null &&
        orgsChoiceMap[scratchOrgSlctn].alias != '' && this.scratchOrgUserEmail == null) {
            // Select scratch org
            this.scratchOrgAlias = orgsChoiceMap[scratchOrgSlctn].alias ;
    } 
    else {
            // Create new scratch org
            if (this.scratchOrgUserEmail == null) {
                this.scratchOrgAlias = Utils.userInputText('Please enter the name of the new scratch org (without spaces or special characters, AND WITH YOUR NAME IN IT FOR GOD SAKE :) ', 5) 
                // Store choice if request in config file 
                if (Utils.userPromptOkCancel('Do you want this new scratch org to be your default one ? (in '+this.ownConfigFile+')', 5)) {
                    Utils.setPropInJsonFile(this.ownConfigFile,"scratchOrgAlias",this.scratchOrgAlias)
                }
            }
            // Define scratch org description as JSON
            if (true)
                this.defJsonCreation()
            doSomething()
    }
}
`,
            sourceAfter: `
if (allowCreation==true) {
    String scratchOrgSlctn ;
    if (this.scratchOrgUserEmail == null) {
        scratchOrgSlctn = Utils.userInputSelect('User input','Please select a scratch org number , or 0 to create a new scratch org : ',orgsChoiceList, 5);
    }
    if (scratchOrgSlctn != null && scratchOrgSlctn != '' &&
        orgsChoiceMap[scratchOrgSlctn] != null && orgsChoiceMap[scratchOrgSlctn].alias != null &&
        orgsChoiceMap[scratchOrgSlctn].alias != '' && this.scratchOrgUserEmail == null) {
        // Select scratch org
        this.scratchOrgAlias = orgsChoiceMap[scratchOrgSlctn].alias ;
    } 
    else {
        // Create new scratch org
        if (this.scratchOrgUserEmail == null) {
            this.scratchOrgAlias = Utils.userInputText('Please enter the name of the new scratch org (without spaces or special characters, AND WITH YOUR NAME IN IT FOR GOD SAKE :) ', 5) 
            // Store choice if request in config file 
            if (Utils.userPromptOkCancel('Do you want this new scratch org to be your default one ? (in '+this.ownConfigFile+')', 5)) {
                Utils.setPropInJsonFile(this.ownConfigFile,"scratchOrgAlias",this.scratchOrgAlias)
            }
        }
        // Define scratch org description as JSON
        if (true) {
            this.defJsonCreation()
        }
        doSomething()
    }
}
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (a == 1 && ( x === 2) && something()) whatever()
`,
            sourceAfter: `
if (a == 1 && ( x === 2) && something()) whatever()
`,
            codeNarcCallsNumber: 1,
        },
        {
            sourceBefore: `
if ((value ==~ /invoice-(EU|US)-\\d+/ || value ==~ /legacy\\(ref-v1/) &&
    total / count > 1 &&
    enabled) return value
nextStatement()
`,
            sourceAfter: `
if ((value ==~ /invoice-(EU|US)-\\d+/ || value ==~ /legacy\\(ref-v1/) &&
    total / count > 1 &&
    enabled) {
    return value
}
nextStatement()
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (a == ')' && // not the end )
    b == "\${c(')')}" /* neither ) */ &&
    list.any { it == 1 }) // comment
    whatever()
else
    whateverElse()
`,
            sourceAfter: `
if (a == ')' && // not the end )
    b == "\${c(')')}" /* neither ) */ &&
    list.any { it == 1 }) { // comment
    whatever()
}
else
    whateverElse()
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (a == 1)
    whatever(b,
        c)
        .somethingElse()
nextStatement()
`,
            sourceAfter: `
if (a == 1) {
    whatever(b,
        c)
        .somethingElse()
}
nextStatement()
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (a == 1)
    /* comment */
    whatever()
`,
            sourceAfter: `
if (a == 1) {
    /* comment */
    whatever()
}
`,
            codeNarcCallsNumber: 2,
        },
        {
            sourceBefore: `
if (a == 1 &&
    b == 2) whatever(); else whateverElse()
`,
            sourceAfter: `
if (a == 1 &&
    b == 2) whatever(); else whateverElse()
`,
            codeNarcCallsNumber: 1,
        },
    ],
};

export { rule };
