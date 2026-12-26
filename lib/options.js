/**
 * @fileoverview Options configuration for optionator.
 * @author Nicolas Vuillamy
 */

//------------------------------------------------------------------------------
// Requirements
//------------------------------------------------------------------------------

import optionator from "optionator";

const defaultServerPort = process.env.SERVER_PORT ? process.env.SERVER_PORT : "7484";

//------------------------------------------------------------------------------
// Initialization and Public Interface
//------------------------------------------------------------------------------

export const optionsDefinition = optionator({
    prepend: "npm-groovy-lint [options]",
    defaults: {
        concatRepeatedArrays: true,
        mergeRepeatedObjects: true,
    },
    options: [
        {
            option: "ext",
            type: "[String]",
            description: "Specify Groovy file extensions",
        },
        {
            option: "source",
            alias: "s",
            type: "String",
            description: "Source text to lint (if no path/files arguments)",
            example: ["import groovyx.net.http.HTTPBuilder\n\nimport class Toto { \n }"],
        },
        {
            option: "sourcefilepath",
            type: "String",
            dependsOn: ["source"],
            description: "Full path of the file whose content is sent in source argument ",
            example: ["C:/some/folder/myScript.groovy", "/var/some/folder/myScript.groovy"],
        },
        {
            option: "parse",
            type: "Boolean",
            description: "Try to parse the source code with GroovyShell and return errors (use argument --no-parse if you want to deactivate)",
        },
        {
            option: "config",
            alias: "c",
            type: "String",
            default: process.cwd(),
            description:
                "Custom path to directory containing GroovyLint config file, or the name of a bundled preset (recommended, advanced, all, format, grails, tests, jenkinsfile, recommended-jenkinsfile).\n Default: Found groovylintrc.js/json/yml/package.json config file, or default npm-groovy-lint config if not defined. \nNote: command-line arguments have priority on config file properties",
            example: ["./config", "./config/whatever", "advanced", "recommended-jenkinsfile"],
        },
        {
            option: "format",
            type: "Boolean",
            description: "Format source code",
        },
        {
            option: "fix",
            type: "Boolean",
            description: "Automatically fix problems when possible",
        },
        {
            option: "fixrules",
            alias: "x",
            type: "String",
            default: "all",
            dependsOn: ["fix"],
            description: "Option for --fix argument: List of rule identifiers to fix (if not specified, all available fixes will be applied)",
            example: ["SpaceBeforeClosingBrace,SpaceAfterClosingBrace,UnusedImport"],
        },
        {
            option: "fixrulesexclude",
            type: "String",
            default: "",
            dependsOn: ["fix"],
            description:
                "Option for --fix argument: Comma-separated list of rule identifiers to exclude from fixes (if not specified, none are excluded). Can be combined with --fixrules",
            example: ["Indentation,IndentationClosingBraces", "UnnecessarySemicolon,SpaceAfterComma"],
        },
        {
            option: "ignorepattern",
            alias: "i",
            type: "String",
            description: "Comma-separated list of Ant-style file patterns specifying files that must be ignored. Default: none",
            example: ["**/test/*"],
        },
        {
            option: "rulesets",
            alias: "r",
            type: "String",
            description:
                "RuleSet file(s) to use for linting. If it is a directory, all rulesets will be used. RuleSet file definition: http://codenarc.github.io/CodeNarc/codenarc-creating-ruleset.html. If not specified, npm-groovy-script default one will be used. Can also be a list of rule identifiers with parameters",
            example: [
                "./config/codenarc/RuleSet-Custom.groovy",
                "./path/to/my/ruleset/files",
                'Indentation{"spacesPerIndentLevel":2,"severity":"warning"},UnnecessarySemicolon,UnnecessaryGString,ConsecutiveBlankLines{"severity":"warning"},NoTabCharacter',
            ],
        },
        {
            option: "rulesetsoverridetype",
            type: "String",
            dependsOn: ["rulesets"],
            enum: ["replaceConfig", "appendConfig"],
            default: "replaceConfig",
            description:
                "If list of rules sent in rulesets option, defines if they replace rules defined in .groovylintrc.json, or if they are appended",
            example: ["replaceConfig", "appendConfig"],
        },
        {
            option: "output",
            alias: "o",
            type: "String",
            default: "txt",
            description: "Output format (txt,json,sarif,html,xml), or path to a file with one of these extensions",
            example: [
                "txt",
                "json",
                "sarif",
                "./logs/myLintResults.txt",
                "./logs/myLintResults.json",
                "./logs/myLintResults.sarif",
                "./logs/myLintResults.html",
                "./logs/myLintResults.xml",
            ],
        },
        {
            option: "loglevel",
            alias: "l",
            type: "String",
            enum: ["error", "warning", "info"],
            default: "info",
            description: "Log level (error,warning,info)",
            example: ["warning", "error"],
        },
        {
            option: "verbose",
            type: "Boolean",
            description: "More outputs in console, including performed fixes",
        },
        {
            option: "failon",
            type: "String",
            enum: ["error", "warning", "info", "none"],
            default: "info",
            description:
                "Defines the error level where CLI will fail (return code = 1). error,warning,info or none. Every failure level includes the more critical ones.",
            example: ["error", "warning", "info", "none"],
        },
        {
            option: "failonerror",
            type: "Boolean",
            description: "(Deprecated) Fails if at least one error is found",
        },
        {
            option: "failonwarning",
            type: "Boolean",
            description: "(Deprecated) Fails if at least one warning is found",
        },
        {
            option: "failoninfo",
            type: "Boolean",
            description: "(Deprecated) Fails if at least one error is found",
        },
        {
            option: "codenarcargs",
            type: "Boolean",
            description:
                "Use core CodeNarc arguments (all npm-groovy-lint arguments will be ignored). Doc: http://codenarc.github.io/CodeNarc/codenarc-command-line.html",
            example: [
                'npm-groovy-lint --codenarcargs -basedir="lib/example" -rulesetfiles="file:lib/example/RuleSet-Groovy.groovy" -maxPriority1Violations=0 -report="xml:ReportTestCodenarc.xml',
            ],
        },
        {
            option: "noserver",
            type: "Boolean",
            description:
                "For better performances, npm-groovy-lint runs a local server to keep CodeNarc alive instead of loading java/groovy at each call. If you don't want that, send this argument",
        },
        {
            option: "serverhost",
            type: "String",
            default: "http://127.0.0.1",
            description:
                "If use of CodeNarc server, host where is the CodeNarc server (default: 127.0.0.1, the server only listens on the IPv4 loopback)",
        },
        {
            option: "serverport",
            type: "String",
            default: defaultServerPort,
            description: `If use of CodeNarc server, port of the CodeNarc server (default: ${defaultServerPort})`,
            example: ["2702"],
        },
        {
            option: "javaexecutable",
            alias: "j",
            type: "String",
            default: "java",
            description: "If you do not want to use default java executable to run CodeNarcServer, you can override it",
            example: [`C:\\Program Files\\Java\\jdk1.8.0_144\\bin\\java.exe`, `/users/nvuillam/jdk1.8.0_144/bin/java`],
        },
        {
            option: "javaoptions",
            type: "String",
            description: "Override java options. Default: -Xms256m and a maximum heap of half the available memory, between -Xmx2048m and -Xmx4096m",
            example: [`-Xms256m,-Xmx4096m`],
        },
        {
            option: "killserver",
            type: "Boolean",
            description: "Terminate the CodeNarcServer if running",
        },
        {
            option: "nolintafter",
            type: "Boolean",
            description: "Skip the control lint after fixes. Rule-triggered fixes and requested syntax validation still run.",
        },
        {
            option: "validatesyntax",
            type: "Boolean",
            description: "Validate final Groovy syntax before writing or returning fixed or formatted source. Disabled by default.",
        },
        {
            option: "returnrules",
            type: "Boolean",
            description: "Return rule descriptions and url if this argument is set",
        },
        {
            option: "insight",
            type: "Boolean",
            default: false,
            description:
                "npm-groovy-lint collects anonymous usage statistics using package https://www.npmjs.com/package/insight. If you want to enable them, use --insight option",
        },
        {
            option: "help",
            alias: "h",
            type: "Boolean",
            description: "Show help (npm-groovy-lint -help OPTIONNAME to see option detail)",
        },
        {
            option: "version",
            alias: "v",
            type: "Boolean",
            description: "Show version",
        },
        {
            option: "path",
            alias: "p",
            type: "path::String",
            default: ".",
            description: "(DEPRECATED) Directory containing the files to lint (default: current directory)",
            example: ["./path/to/my/groovy/files"],
        },
        {
            option: "files",
            alias: "f",
            type: "String",
            description: "(DEPRECATED) Comma-separated list of Ant-style file patterns specifying files that must be included",
            example: ["**/Jenkinsfile", "**/*.groovy", "**/*.gradle"],
        },
        {
            option: "parallelism",
            alias: "P",
            type: "Int",
            description: "Number of threads used to analyse files in parallel (default: auto, max 4). Use 1 to disable.",
        },
    ],
    mutuallyExclusive: [
        ["files", "source", "codenarcargs", "help", "version"],
        ["failonerror", "failonwarning", "failoninfo"],
        [
            "codenarcargs",
            [
                "failonerror",
                "failonwarning",
                "failoninfo",
                "path",
                "files",
                "source",
                "format",
                "fix",
                "fixrules",
                "config",
                "returnrules",
                "killserver",
                "nolintafter",
                "noserver",
                "serverhost",
                "serverport",
            ],
        ],
        ["noserver", ["serverhost", "serverport", "killserver"]],
        ["fix", "format"],
        [
            ["fix", "format"],
            ["failonerror", "failonwarning", "failoninfo"],
        ],
    ],
});

optionsDefinition.defaultServerPort = defaultServerPort;
