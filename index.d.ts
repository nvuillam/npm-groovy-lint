declare module "npm-groovy-lint" {
    export interface NpmGroovyLintOptions {
        /** Validate the final syntax before publishing fixes or formatting changes. Off by default. */
        validatesyntax?: boolean;
        [option: string]: unknown;
    }

    export interface FixErrorsOptions extends NpmGroovyLintOptions {
        source?: string;
        fixrules?: string;
        fixrulesexclude?: string;
        nolintafter?: boolean;
        verbose?: boolean;
    }

    export default class NpmGroovyLint {
        constructor(args?: string[] | NpmGroovyLintOptions, internalOptions?: { parseOptions?: boolean; origin?: string; requestKey?: string });
        run(): Promise<this>;
        fixErrors(errorIds?: number[], options?: FixErrorsOptions): Promise<void>;
        [member: string]: any;
    }
}