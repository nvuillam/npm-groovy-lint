package com.nvuillam

import com.fasterxml.jackson.databind.JsonNode
import groovy.transform.CompileStatic
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.InvalidPathException
import java.nio.file.Path
import java.security.MessageDigest
import org.codehaus.groovy.GroovyBugError
import org.codehaus.groovy.control.CompilationFailedException
import org.codehaus.groovy.control.ErrorCollector
import org.codehaus.groovy.control.SourceUnit
import org.codehaus.groovy.syntax.SyntaxException

/** Checks only Groovy parsing and AST conversion, with one SourceUnit per input. */
@CompileStatic
final class GroovySyntaxVerifier {

    static Map verify(JsonNode request) {
        JsonNode sources = request?.get('sources')
        if (sources == null || !sources.isArray()) {
            return null
        }
        List<Map> results = []
        for (JsonNode item : sources) {
            results.add(verifyItem(item))
        }
        return [results: results]
    }

    private static Map verifyItem(JsonNode item) {
        JsonNode id = item.path('id')
        Map<String, Object> result = new LinkedHashMap<String, Object>([id: id.textValue(), status: 'unavailable'])
        String name = item.path('name').textValue()
        if (!id.isTextual() || name == null) {
            return result
        }
        String text = readVerifiedText(item)
        if (text == null) {
            return result
        }

        SourceUnit source = null
        try {
            source = SourceUnit.create(name, text)
            source.parse()
            source.nextPhase()
            // Build the conversion AST without SourceUnit.convert()'s optional XML output.
            // Do not create a CompilationUnit: it can run transforms or compiler hooks.
            source.buildAST()
            source.completePhase()
            result.put('status', 'valid')
        } catch (CompilationFailedException ignored) {
            ErrorCollector errors = source.errorCollector
            for (int i = 0; i < errors.errorCount; i++) {
                SyntaxException syntax = errors.getSyntaxError(i)
                if (syntax != null) {
                    result.put('status', 'syntax_error')
                    if (syntax.startLine > 0) {
                        result.put('line', syntax.startLine)
                    }
                    if (syntax.startColumn > 0) {
                        result.put('column', syntax.startColumn)
                    }
                    break
                }
            }
        } catch (RuntimeException | GroovyBugError | LinkageError ignored) {
            // Do not expose source excerpts or treat an internal failure as a syntax error.
        }
        return result
    }

    private static String readVerifiedText(JsonNode item) {
        String file = item.path('path').textValue()
        String sha256 = item.path('sha256').textValue()
        if (file == null || sha256 == null || !(sha256 ==~ /[0-9a-f]{64}/)) {
            return null
        }
        try {
            Path path = Path.of(file)
            if (!path.isAbsolute() || !Files.isRegularFile(path)) {
                return null
            }
            // Decode only the bytes that matched. The file may change after the read.
            final int maxBytes = 50 * 1024 * 1024
            if (Files.size(path) > maxBytes) return null
            byte[] bytes = Files.newInputStream(path).withCloseable { InputStream stream ->
                stream.readNBytes(maxBytes + 1)
            }
            if (bytes.length > maxBytes) return null
            String digest = HexFormat.of().formatHex(MessageDigest.getInstance('SHA-256').digest(bytes))
            if (digest != sha256) {
                return null
            }
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
        } catch (IOException | InvalidPathException | SecurityException ignored) {
            return null
        }
    }

}
