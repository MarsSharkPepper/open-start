package dev.opencontext.server.ingest;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.UniqueConstraint;
import lombok.Getter;
import lombok.NoArgsConstructor;

import java.time.Instant;

/**
 * Mirrors the {@code events} table. Writes go through the native
 * {@code ON CONFLICT} insert in {@link EventRepository}; this entity exists for
 * schema validation and future read paths.
 */
@Entity
@Table(name = "events",
        uniqueConstraints = @UniqueConstraint(
                name = "uq_events_user_client_event",
                columnNames = {"user_id", "client_event_id"}))
@Getter
@NoArgsConstructor
public class EventEntity {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "user_id", nullable = false)
    private Long userId;

    @Column(name = "client_event_id", nullable = false, length = 64)
    private String clientEventId;

    @Column(name = "agent", nullable = false, length = 32)
    private String agent;

    @Column(name = "event_type", length = 64)
    private String eventType;

    @Column(name = "captured_at", nullable = false)
    private Instant capturedAt;

    @Column(name = "received_at", nullable = false, updatable = false)
    private Instant receivedAt = Instant.now();

    @Column(name = "payload", nullable = false, columnDefinition = "jsonb")
    private String payload;
}
