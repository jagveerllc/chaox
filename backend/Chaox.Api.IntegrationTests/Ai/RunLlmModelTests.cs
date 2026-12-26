using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Anthropic;
using Anthropic.Core;
using Chaox.Application.Runs.Llm;
using Chaox.Infrastructure.Ai;
using FluentAssertions;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Ai;

/// <summary>
/// A run's prompt with a schema asks for structured output, read off the wire of the <c>anthropic</c> provider's own chat
/// client; a refused format is asked again without it, and the rest of the batch goes without it.
/// </summary>
public class RunLlmModelTests
{
    private static readonly JsonElement Schema = JsonDocument.Parse(
        """{"type":"object","properties":{"action":{"enum":["buy","sell"]},"size":{"type":"integer","minimum":1}},"required":["action"]}""")
        .RootElement.Clone();

    [Fact]
    public async Task APromptWithASchema_AsksForThatFormat()
    {
        var handler = new ScriptedHandler();
        var model = Model(handler);

        var answer = await model.CompleteAsync(new LlmPrompt("sys", "trade?", 50, 0.2, ModelId, Schema), CancellationToken.None);
        await model.CompleteAsync(new LlmPrompt("sys", "plain", 50, null, ModelId), CancellationToken.None);

        answer.Text.Should().Be("""{"action":"buy"}""");
        var format = handler.Bodies[0]["output_config"]!["format"]!;
        format["type"]!.GetValue<string>().Should().Be("json_schema");
        var schema = format["schema"]!;
        schema["additionalProperties"]!.GetValue<bool>().Should().BeFalse();
        schema["properties"]!["action"]!["enum"]!.AsArray().Select(e => e!.GetValue<string>()).Should().Equal("buy", "sell");
        schema["required"]!.AsArray().Select(e => e!.GetValue<string>()).Should().Equal("action");
        handler.Bodies[0]["system"]!.ToJsonString().Should().Contain("sys");
        handler.Bodies[1]["output_config"].Should().BeNull("a prompt without a schema asks for text");
    }

    [Fact]
    public async Task ARefusedFormat_IsAskedAgainWithout_AndTheBatchGoesOnWithout()
    {
        var handler = new ScriptedHandler(
            (HttpStatusCode.BadRequest, """{"type":"error","error":{"type":"invalid_request_error","message":"output_config.format is not supported"}}"""));
        var model = Model(handler);

        var first = await model.CompleteAsync(new LlmPrompt(null, "a", 50, null, ModelId, Schema), CancellationToken.None);
        var second = await model.CompleteAsync(new LlmPrompt(null, "b", 50, null, ModelId, Schema), CancellationToken.None);

        first.Text.Should().Be("""{"action":"buy"}""");
        second.InputTokens.Should().Be(7);
        handler.Bodies.Select(b => b["output_config"] is not null).Should().Equal(true, false, false);
        var fresh = new ScriptedHandler();
        await Model(fresh).CompleteAsync(new LlmPrompt(null, "c", 50, null, ModelId, Schema), CancellationToken.None);
        fresh.Bodies.Single()["output_config"].Should().NotBeNull("another batch tries the format again");
    }

    [Fact]
    public async Task AQuotaOrCredentialFailure_IsntBlamedOnTheFormat()
    {
        var handler = new ScriptedHandler(
            (HttpStatusCode.TooManyRequests, """{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}"""));
        var model = Model(handler);

        var act = () => model.CompleteAsync(new LlmPrompt(null, "a", 50, null, ModelId, Schema), CancellationToken.None);

        await act.Should().ThrowAsync<Exception>();
        handler.Bodies.Should().ContainSingle("the caller classifies and answers it, as before");
    }

    [Fact]
    public async Task AModelThatTakesNoTemperature_IsAskedAgainWithout_AndTheRunsLogSaysSo()
    {
        var handler = new ScriptedHandler(
            (HttpStatusCode.BadRequest, """{"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is not supported by this model"}}"""));
        var model = Model(handler);

        var first = await model.CompleteAsync(new LlmPrompt(null, "a", 50, 0.7, ModelId, Schema), CancellationToken.None);
        var second = await model.CompleteAsync(new LlmPrompt(null, "b", 50, 0.7, ModelId, Schema), CancellationToken.None);
        var plain = await model.CompleteAsync(new LlmPrompt(null, "c", 50, null, ModelId), CancellationToken.None);

        new[] { first.Note, second.Note }.Should().AllBe("claude-test takes no temperature: it answers without one");
        plain.Note.Should().BeNull();
        handler.Bodies.Select(b => b["temperature"] is not null).Should().Equal(true, false, false, false);
        handler.Bodies.Take(3).Should().AllSatisfy(b => b["output_config"].Should().NotBeNull("the format wasn't what it refused"));
    }

    private const string ModelId = "claude-test";

    private static RunLlmModel Model(ScriptedHandler handler)
    {
        var client = new AnthropicClient(new ClientOptions
        {
            ApiKey = "k",
            BaseUrl = "http://anthropic.test",
            HttpClient = new HttpClient(handler),
            MaxRetries = 0
        });
        IChatClient chat = new AnthropicPromptCaching(client.AsIChatClient(ModelId, 1000), cacheConversation: false);
        return new RunLlmModel(chat, new AiProviderErrors(), NullLogger<RunLlmModel>.Instance);
    }

    private const string Answer = """
        {"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[{"type":"text","text":"{\"action\":\"buy\"}"}],
         "stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":7,"output_tokens":5}}
        """;

    /// <summary>Answers the scripted failures first, then <see cref="Answer"/>; keeps every request body.</summary>
    private sealed class ScriptedHandler(params (HttpStatusCode Status, string Body)[] failures) : HttpMessageHandler
    {
        private readonly Queue<(HttpStatusCode Status, string Body)> _failures = new(failures);

        public List<JsonObject> Bodies { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var sent = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!.AsObject();
            lock (Bodies)
                Bodies.Add(sent);
            var (status, body) = _failures.TryDequeue(out var failure) ? failure : (HttpStatusCode.OK, Answer);
            return new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }
}
