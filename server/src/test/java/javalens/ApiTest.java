package javalens;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.*;

/** The endpoints over real HTTP: who may call them. */
class ApiTest {
    @Test
    void otherWebsitesCannotRunCode() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Api.register(server);
        server.start();
        try (HttpClient client = HttpClient.newHttpClient()) {
            assertEquals(403, post(client, server, "/run", "same-site").statusCode()); // a page on another localhost port
            for (String path : new String[]{"/run", "/count", "/compare", "/complete"}) {
                assertEquals(403, post(client, server, path, "cross-site").statusCode(), path);
            }
            // the page itself, and programs that aren't browsers
            assertEquals(200, post(client, server, "/run", "same-origin").statusCode());
            assertEquals(200, post(client, server, "/run", null).statusCode());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void aWebsiteUsingThisComputersAddressCannotRunCode() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Api.register(server);
        server.start();
        try {
            int port = server.getAddress().getPort();
            assertEquals("403", status(port, "Host: evil.example:" + port)); // its name now points here (DNS rebinding)
            assertEquals("403", status(port, "Host: localhost.evil.example"));
            assertEquals("403", status(port, "Host: localhost:" + port + "\r\nOrigin: https://evil.example"));
            assertEquals("200", status(port, "Host: localhost:" + port + "\r\nOrigin: http://localhost:" + port));
            assertEquals("200", status(port, "Host: [::1]:" + port));
            // a forwarded address (VS Code in a browser): the browser vouches for the page
            assertEquals("200", status(port, "Host: abc-7070.app.github.dev\r\nSec-Fetch-Site: same-origin"));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void classModeRunsOnlyJava() throws Exception {
        ClassRoom room = new ClassRoom("ABCDEF", 1);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        Api.register(server, room);
        try {
            for (String lang : new String[]{"python", "cpp"}) {
                assertTrue(Api.otherLanguage(lang, java.util.Map.of("code", ""), Api.Mode.TRACE, 0).contains("Only Java programs"), lang);
            }
        } finally {
            Api.register(HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0)); // back to normal for the other tests
        }
    }

    /** The status of a POST /run with these headers (HttpClient doesn't let you choose Host). */
    private static String status(int port, String headers) throws Exception {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            String body = "{\"code\":\"class A {\"}";
            socket.getOutputStream().write(("POST /run HTTP/1.1\r\n" + headers + "\r\nConnection: close\r\nContent-Length: " + body.length()
                    + "\r\n\r\n" + body).getBytes(StandardCharsets.US_ASCII));
            return new String(socket.getInputStream().readAllBytes(), StandardCharsets.UTF_8).split(" ")[1];
        }
    }

    private static HttpResponse<String> post(HttpClient client, HttpServer server, String path, String site) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + server.getAddress().getPort() + path))
                .POST(HttpRequest.BodyPublishers.ofString("{\"code\":\"class A {\"}"));
        if (site != null) b.header("Sec-Fetch-Site", site);
        return client.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }
}
