package dev.opencontext.server.ingest;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.opencontext.server.auth.UserContext;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;

/**
 * Persists one hook payload. The body is stored verbatim (raw-passthrough
 * decision); only the indexing fields are extracted.
 */
@Service
public class IngestService {

    private final EventRepository eventRepository;
    private final UserContext userContext;
    private final ObjectMapper objectMapper;

    public IngestService(EventRepository eventRepository,
                         UserContext userContext,
                         ObjectMapper objectMapper) {
        this.eventRepository = eventRepository;
        this.userContext = userContext;
        this.objectMapper = objectMapper;
    }

    @Transactional
    public void ingest(JsonNode body) {
        Long userId = userContext.getUserId();

        String clientEventId = text(body, "client_event_id");
        String agent = text(body, "agent");
        String eventType = firstNonBlank(text(body, "hook_event_name"), text(body, "event_name"));
        Instant capturedAt = parseInstant(text(body, "captured_at"));

        if (clientEventId == null || agent == null || capturedAt == null) {
            throw new IllegalArgumentException(
                    "missing required fields: client_event_id, agent, captured_at");
        }

        String payload;
        try {
            payload = objectMapper.writeValueAsString(body);
        } catch (Exception e) {
            throw new IllegalArgumentException("failed to serialize payload", e);
        }

        eventRepository.insertOnConflictDoNothing(
                userId, clientEventId, agent, eventType, capturedAt, Instant.now(), payload);
    }

    private static String text(JsonNode node, String field) {
        JsonNode v = node.get(field);
        return (v == null || v.isNull()) ? null : v.asText();
    }

    private static String firstNonBlank(String a, String b) {
        return (a != null && !a.isBlank()) ? a : b;
    }

    private static Instant parseInstant(String s) {
        return s == null ? null : Instant.parse(s);
    }
}
