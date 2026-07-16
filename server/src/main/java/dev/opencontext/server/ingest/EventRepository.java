package dev.opencontext.server.ingest;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;

public interface EventRepository extends JpaRepository<EventEntity, Long> {

    /**
     * Idempotent insert: retries with the same {@code (user_id, client_event_id)}
     * collapse to the existing row.
     */
    @Modifying
    @Query(value = """
            INSERT INTO events (user_id, client_event_id, agent, event_type, captured_at, received_at, payload)
            VALUES (:userId, :clientEventId, :agent, :eventType, :capturedAt, :receivedAt, CAST(:payload AS jsonb))
            ON CONFLICT (user_id, client_event_id) DO NOTHING
            """, nativeQuery = true)
    void insertOnConflictDoNothing(@Param("userId") Long userId,
                                   @Param("clientEventId") String clientEventId,
                                   @Param("agent") String agent,
                                   @Param("eventType") String eventType,
                                   @Param("capturedAt") Instant capturedAt,
                                   @Param("receivedAt") Instant receivedAt,
                                   @Param("payload") String payload);

    long countByUserId(Long userId);
}
