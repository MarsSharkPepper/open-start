package dev.opencontext.server.auth;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Map;

/**
 * Authenticates {@code /v1/**} requests via an {@code Authorization: Bearer <key>}
 * header. The raw key is SHA-256 hashed and looked up in {@code api_keys};
 * on hit the resolved {@code user_id} is stored on the request-scoped
 * {@link UserContext}. Misses return 401.
 */
@Component
public class ApiKeyAuthFilter extends OncePerRequestFilter {

    private static final String BEARER_PREFIX = "Bearer ";

    private final ApiKeyRepository apiKeyRepository;
    private final UserContext userContext;
    private final ObjectMapper objectMapper;

    public ApiKeyAuthFilter(ApiKeyRepository apiKeyRepository,
                            UserContext userContext,
                            ObjectMapper objectMapper) {
        this.apiKeyRepository = apiKeyRepository;
        this.userContext = userContext;
        this.objectMapper = objectMapper;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain filterChain) throws ServletException, IOException {
        String header = request.getHeader("Authorization");
        if (header == null || !header.startsWith(BEARER_PREFIX)) {
            reject(response, "missing or malformed Authorization header");
            return;
        }
        String rawKey = header.substring(BEARER_PREFIX.length()).trim();
        if (rawKey.isEmpty()) {
            reject(response, "empty bearer token");
            return;
        }
        String hash = KeyHashing.sha256Hex(rawKey);
        ApiKey apiKey = apiKeyRepository.findByKeyHashAndRevokedAtIsNull(hash).orElse(null);
        if (apiKey == null) {
            reject(response, "invalid api key");
            return;
        }
        userContext.setUserId(apiKey.getUserId());
        filterChain.doFilter(request, response);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        // Only authenticate /v1/** endpoints; actuator and others stay public.
        return !request.getRequestURI().startsWith("/v1/");
    }

    private void reject(HttpServletResponse response, String message) throws IOException {
        response.setStatus(HttpStatus.UNAUTHORIZED.value());
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.getWriter().write(
                objectMapper.writeValueAsString(Map.of("status", "error", "message", message)));
    }
}
