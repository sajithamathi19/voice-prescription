package com.scriptmd.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;

/**
 * Only the API gateway may call this service. It sends the shared secret in
 * X-Internal-Token. The health check stays open so the host can probe it.
 */
@Component
public class InternalTokenFilter extends OncePerRequestFilter {

    private final String expected;

    public InternalTokenFilter(@Value("${scriptmd.internal-token:}") String expected) {
        this.expected = expected == null ? "" : expected;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if (expected.isEmpty() || req.getRequestURI().endsWith("/health")) {
            chain.doFilter(req, res);
            return;
        }
        String got = req.getHeader("X-Internal-Token");
        boolean ok = got != null && MessageDigest.isEqual(
                got.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8));
        if (!ok) {
            res.setStatus(401);
            res.setContentType("application/json");
            res.getWriter().write("{\"message\":\"internal token required\"}");
            return;
        }
        chain.doFilter(req, res);
    }
}
