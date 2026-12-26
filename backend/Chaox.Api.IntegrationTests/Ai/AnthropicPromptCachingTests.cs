using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Anthropic;
using Anthropic.Core;
using Chaox.Infrastructure.Ai;
using FluentAssertions;
using Microsoft.Extensions.AI;
using Xunit;

namespace Chaox.Api.IntegrationTests.Ai;

/// <summary>
/// What the <c>anthropic</c> provider's requests carry for prompt caching, read off the wire from the SDK's own chat
/// client (<see cref="AnthropicPromptCaching"/> around it).
/// </summary>
public class AnthropicPromptCachingTests
{
    private const string Model = "claude-test";

    [Fact]
    public async Task AgentRequests_MarkTheSystemPrompt_AndTheWholeRequest()
    {
        var handler = new CapturingHandler(Streamed);
        using var chat = Client(handler, cacheConversation: true);
        var system = new ChatMessage(ChatRole.System, "You are Chaox's agent." + new string('.', 100));
        var messages = new List<ChatMessage>
        {
            system,
            new(ChatRole.User, "Make a pendulum."),
            new(ChatRole.Assistant, [new FunctionCallContent("call-1", "check_simulation", new Dictionary<string, object?> { ["code"] = "x" })]),
            new(ChatRole.Tool, [new FunctionResultContent("call-1", "ok")])
        };
        var tool = AIFunctionFactory.Create((string code) => code, "check_simulation", "Checks code.");
        var options = new ChatOptions { ModelId = "claude-agent", MaxOutputTokens = 4096, Temperature = 0.5f, Tools = [tool] };

        var updates = new List<ChatResponseUpdate>();
        await foreach (var update in chat.GetStreamingResponseAsync(messages, options))
            updates.Add(update);

        var body = handler.Body!;
        body["cache_control"].Should().BeNull("block markers only: a gateway may not know the top-level field");
        var systemBlocks = body["system"]!.AsArray();
        systemBlocks[^1]!["cache_control"]!["type"]!.GetValue<string>().Should().Be("ephemeral");
        systemBlocks[^1]!["text"]!.GetValue<string>().Should().StartWith("You are Chaox's agent.");
        var last = body["messages"]!.AsArray()[^1]!["content"]!.AsArray()[^1]!;
        last["type"]!.GetValue<string>().Should().Be("tool_result");
        last["cache_control"]!["type"]!.GetValue<string>().Should().Be("ephemeral", "the conversation so far is cached for the next call");
        body["model"]!.GetValue<string>().Should().Be("claude-agent");
        body["max_tokens"]!.GetValue<long>().Should().Be(4096);
        body["temperature"]!.GetValue<double>().Should().Be(0.5);
        body["stream"]!.GetValue<bool>().Should().BeTrue();
        body["tools"]!.AsArray().Should().ContainSingle().Which!["name"]!.GetValue<string>().Should().Be("check_simulation");
        body["messages"]!.AsArray().Should().HaveCount(3, "the person's message, the call and its result");
        body.ToJsonString().Split("cache_control").Should().HaveCount(3, "two breakpoints: the system's and the conversation's");

        // The caller's history is unchanged: the next call marks its own copy, so markers never pile up.
        messages.SelectMany(m => m.Contents).Should().OnlyContain(c => c.AdditionalProperties == null);
        var usage = updates.SelectMany(u => u.Contents).OfType<UsageContent>().Single().Details;
        usage.InputTokenCount.Should().Be(1000, "cached tokens are still input tokens, so metering is unchanged");
        usage.CachedInputTokenCount.Should().Be(900);
    }

    [Fact]
    public async Task RunRequests_MarkOnlyTheSystemPrompt()
    {
        var handler = new CapturingHandler(Answer);
        using var chat = Client(handler, cacheConversation: false);

        var response = await chat.GetResponseAsync(
            [new ChatMessage(ChatRole.System, "Answer as a trader."), new ChatMessage(ChatRole.User, "Buy or sell?")],
            new ChatOptions { MaxOutputTokens = 256 });

        response.Text.Should().Be("hi");
        var body = handler.Body!;
        body["system"]!.AsArray()[^1]!["cache_control"]!["type"]!.GetValue<string>().Should().Be("ephemeral");
        body["messages"]!.ToJsonString().Should().NotContain("cache_control", "a cx.llm() prompt is sent once");
        body["model"]!.GetValue<string>().Should().Be(Model);
        body["max_tokens"]!.GetValue<long>().Should().Be(256);
    }

    [Fact]
    public async Task WithoutASystemMessage_OnlyTheLastMessageIsMarked()
    {
        var handler = new CapturingHandler(Answer);
        using var chat = Client(handler, cacheConversation: true);

        await chat.GetResponseAsync([new ChatMessage(ChatRole.User, "Hello")]);

        var body = handler.Body!;
        body["system"].Should().BeNull();
        var message = body["messages"]!.AsArray().Should().ContainSingle().Subject!;
        message["content"]!.AsArray()[^1]!["cache_control"]!["type"]!.GetValue<string>().Should().Be("ephemeral");
        body["model"]!.GetValue<string>().Should().Be(Model);
        body["max_tokens"]!.GetValue<long>().Should().Be(1000, "the client's default output cap");
    }

    [Fact]
    public void Marked_CopiesOnlyTheLastSystemText()
    {
        var first = new ChatMessage(ChatRole.System, "One");
        var second = new ChatMessage(ChatRole.System, [new TextContent("Two"), new TextContent("Three")]);
        var user = new ChatMessage(ChatRole.User, "Hi");

        var marked = AnthropicPromptCaching.Marked([first, second, user], conversation: false);

        marked[0].Should().BeSameAs(first);
        marked[2].Should().BeSameAs(user);
        marked[1].Should().NotBeSameAs(second);
        marked[1].Contents[0].Should().BeSameAs(second.Contents[0]);
        marked[1].Contents[1].Should().BeOfType<TextContent>().Which.Text.Should().Be("Three");
        marked[1].Contents[1].AdditionalProperties.Should().ContainKey("anthropic:cache_control");
        second.Contents[1].AdditionalProperties.Should().BeNull();
    }

    [Fact]
    public void Marked_SkipsContentItCannotMark()
    {
        var system = new ChatMessage(ChatRole.System, "Guide");
        var call = new FunctionCallContent("c", "get_run");
        var tool = new ChatMessage(ChatRole.Tool, [new FunctionResultContent("c", "{}"), new DataContent(new byte[] { 1 }, "image/png")]);

        var marked = AnthropicPromptCaching.Marked([system, new ChatMessage(ChatRole.Assistant, [call]), tool], conversation: true);

        marked[1].Contents.Single().Should().BeSameAs(call);
        marked[2].Contents[0].Should().BeOfType<FunctionResultContent>().Which.CallId.Should().Be("c");
        marked[2].Contents[0].AdditionalProperties.Should().ContainKey("anthropic:cache_control");
        marked[2].Contents[1].Should().BeSameAs(tool.Contents[1]);
        AnthropicPromptCaching.Marked([new ChatMessage(ChatRole.System, "")], conversation: true).Single().Contents.Single()
            .AdditionalProperties.Should().BeNull("an empty text is no breakpoint");
    }

    private static AnthropicPromptCaching Client(CapturingHandler handler, bool cacheConversation)
    {
        var client = new AnthropicClient(new ClientOptions
        {
            ApiKey = "k",
            BaseUrl = "http://anthropic.test",
            HttpClient = new HttpClient(handler),
            MaxRetries = 0
        });
        return new AnthropicPromptCaching(client.AsIChatClient(Model, 1000), cacheConversation);
    }

    private const string Answer = """
        {"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[{"type":"text","text":"hi"}],
         "stop_reason":"end_turn","stop_sequence":null,
         "usage":{"input_tokens":100,"output_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}
        """;

    private static readonly string Streamed = string.Join("\n\n",
        """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-agent","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":100,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":900}}}""",
        """event: content_block_start""" + "\n" + """data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}""",
        """event: content_block_delta""" + "\n" + """data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}""",
        """event: content_block_stop""" + "\n" + """data: {"type":"content_block_stop","index":0}""",
        """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}""",
        """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""") + "\n\n";

    private sealed class CapturingHandler(string answer) : HttpMessageHandler
    {
        public JsonObject? Body { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!.AsObject();
            var streamed = Body["stream"]?.GetValue<bool>() == true;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(answer, Encoding.UTF8, streamed ? "text/event-stream" : "application/json")
            };
        }
    }
}
