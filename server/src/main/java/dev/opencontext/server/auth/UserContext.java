package dev.opencontext.server.auth;

import org.springframework.stereotype.Component;
import org.springframework.web.context.annotation.RequestScope;

/**
 * Request-scoped holder for the authenticated user id. Populated by
 * {@link ApiKeyAuthFilter} after a successful bearer-token lookup.
 */
@Component
@RequestScope
public class UserContext {

    private Long userId;

    public void setUserId(Long userId) {
        this.userId = userId;
    }

    public Long getUserId() {
        if (userId == null) {
            throw new IllegalStateException(
                    "UserContext not populated; auth filter did not run for this request.");
        }
        return userId;
    }
}
