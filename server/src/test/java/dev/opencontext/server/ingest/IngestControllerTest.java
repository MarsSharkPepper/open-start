package dev.opencontext.server.ingest;

import com.fasterxml.jackson.databind.JsonNode;
import dev.opencontext.server.auth.ApiKey;
import dev.opencontext.server.auth.ApiKeyAuthFilter;
import dev.opencontext.server.auth.ApiKeyRepository;
import dev.opencontext.server.auth.KeyHashing;
import dev.opencontext.server.auth.UserContext;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import java.util.Optional;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Web-slice test covering the auth filter and the ingest controller together.
 * No database is loaded: repositories are mocked.
 */
@WebMvcTest(IngestController.class)
@Import({ApiKeyAuthFilter.class, UserContext.class, IngestService.class})
class IngestControllerTest {

    private static final String VALID_KEY = "sk-valid-test-key-1234";
    private static final String VALID_HASH = KeyHashing.sha256Hex(VALID_KEY);

    @Autowired
    MockMvc mockMvc;

    @MockBean
    ApiKeyRepository apiKeyRepository;

    @MockBean
    EventRepository eventRepository;

    @Test
    void ingest_withoutBearer_returns401() throws Exception {
        mockMvc.perform(post("/v1/ingest")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"client_event_id\":\"x\"}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void ingest_withUnknownKey_returns401() throws Exception {
        when(apiKeyRepository.findByKeyHashAndRevokedAtIsNull(any())).thenReturn(Optional.empty());

        mockMvc.perform(post("/v1/ingest")
                        .header("Authorization", "Bearer sk-bogus")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"client_event_id\":\"x\"}"))
                .andExpect(status().isUnauthorized());

        verify(eventRepository, never()).insertOnConflictDoNothing(
                any(), any(), any(), any(), any(), any(), any());
    }

    @Test
    void ingest_withValidKey_persistsAndReturns200() throws Exception {
        when(apiKeyRepository.findByKeyHashAndRevokedAtIsNull(VALID_HASH))
                .thenReturn(Optional.of(new ApiKey(1L, VALID_HASH, "dev")));

        String body = """
                {"client_event_id":"abc123","agent":"claude_code",
                 "captured_at":"2026-07-14T10:00:00Z","hook_event_name":"UserPromptSubmit",
                 "prompt":"hi"}
                """;

        mockMvc.perform(post("/v1/ingest")
                        .header("Authorization", "Bearer " + VALID_KEY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isOk())
                .andExpect(content().contentType(MediaType.APPLICATION_JSON))
                .andExpect(jsonPath("$.status").value("ok"));

        verify(eventRepository).insertOnConflictDoNothing(
                any(), any(), any(), any(), any(), any(), any());
    }

    @Test
    void ingest_validKeyButMissingRequiredFields_returns400() throws Exception {
        when(apiKeyRepository.findByKeyHashAndRevokedAtIsNull(VALID_HASH))
                .thenReturn(Optional.of(new ApiKey(1L, VALID_HASH, "dev")));

        // agent + captured_at missing
        String body = "{\"client_event_id\":\"abc123\"}";

        mockMvc.perform(post("/v1/ingest")
                        .header("Authorization", "Bearer " + VALID_KEY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.status").value("error"));

        verify(eventRepository, never()).insertOnConflictDoNothing(
                any(), any(), any(), any(), any(), any(), any());
    }
}
