using System.Net;
using System.Text;
using System.Text.Json;
using Chaox.Application.Runs.Llm;
using Chaox.Infrastructure.Ai;
using FluentAssertions;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Ai;

/// <summary>
/// Gemini's thinking counts as output and its tool-use prompt as input, read off the wire of the <c>gemini</c> provider's
/// own chat client: Google.GenAI reports both apart from the counts Microsoft.Extensions.AI meters
/// (<see cref="GeminiUsage"/>), in an answer (runs) and in a stream (the agent).
/// </summary>
public class GeminiUsageTests
{
    // 120 prompt tokens, 100 of them read from the cache, 10 answer tokens and 250 thinking tokens.
    private const string Usage =
        """{"promptTokenCount":120,"cachedContentTokenCount":100,"candidatesTokenCount":10,"thoughtsTokenCount":250,"totalTokenCount":380}""";

    private const string Answer =
        """{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":""" + Usage +
        ""","modelVersion":"gemini-test"}""";

    [Fact]
    public async Task TheSdk_ReportsThinkingApartFromOutput()
    {
        // Why GeminiUsage exists: if a later Google.GenAI counts thinking in OutputTokenCount, this fails, and
        // GeminiUsage.Counted (which then leaves the counts alone) can go.
        var response = await Sdk(new GeminiHandler()).GetResponseAsync("Hi");

        response.Usage!.OutputTokenCount.Should().Be(10);
        response.Usage.ReasoningTokenCount.Should().Be(250);
        response.Usage.InputTokenCount.Should().Be(120);
        response.Usage.CachedInputTokenCount.Should().Be(100);
    }

    [Fact]
    public async Task ARunsCall_CountsTheThinkingAsOutput_AndTheCachedInput()
    {
        var model = new RunLlmModel(new GeminiUsage(Sdk(new GeminiHandler())), new AiProviderErrors(), NullLogger<RunLlmModel>.Instance);

        var completion = await model.CompleteAsync(new LlmPrompt(null, "Hi", 500, null, "gemini-test"), CancellationToken.None);

        completion.Should().BeEquivalentTo(new LlmCompletion("hi", "gemini-test", 120, 260, 100, 380));
    }

    [Fact]
    public async Task ARunsCall_ThinksLittle_AndHasRoomForIt()
    {
        var handler = new GeminiHandler();
        var model = new RunLlmModel(new GeminiThinking(new GeminiUsage(Sdk(handler))), new AiProviderErrors(), NullLogger<RunLlmModel>.Instance);

        await model.CompleteAsync(new LlmPrompt(null, "Hi", 120, null, "gemini-test"), CancellationToken.None);

        var config = JsonDocument.Parse(handler.Request!).RootElement.GetProperty("generationConfig");
        config.GetProperty("maxOutputTokens").GetInt32().Should().Be(120 + GeminiThinking.Tokens);
        config.GetProperty("thinkingConfig").GetProperty("thinkingLevel").GetString().Should().Be("LOW");
    }

    [Theory]
    [InlineData(ReasoningEffort.Low, "LOW")]
    [InlineData(ReasoningEffort.Medium, "MEDIUM")]
    [InlineData(ReasoningEffort.High, "HIGH")]
    public async Task TheSdk_AsksForAThinkingLevel(ReasoningEffort effort, string level)
    {
        var handler = new GeminiHandler();

        await Sdk(handler).GetResponseAsync("Hi", new ChatOptions { Reasoning = new ReasoningOptions { Effort = effort } });

        JsonDocument.Parse(handler.Request!).RootElement.GetProperty("generationConfig").GetProperty("thinkingConfig")
            .GetProperty("thinkingLevel").GetString().Should().Be(level);
    }

    [Fact]
    public async Task AStream_CountsTheThinkingAsOutput()
    {
        var chat = new GeminiUsage(Sdk(new GeminiHandler()));

        var updates = new List<ChatResponseUpdate>();
        await foreach (var update in chat.GetStreamingResponseAsync("Hi"))
            updates.Add(update);

        var usage = updates.SelectMany(u => u.Contents).OfType<UsageContent>().Last().Details;
        usage.InputTokenCount.Should().Be(120);
        usage.CachedInputTokenCount.Should().Be(100);
        usage.OutputTokenCount.Should().Be(260);
        updates.ToChatResponse().Text.Should().Be("hi");
    }

    [Fact]
    public void TheToolUsePrompt_CountsAsInput()
    {
        var counted = GeminiUsage.Counted(new UsageDetails
        {
            InputTokenCount = 100,
            OutputTokenCount = 10,
            ReasoningTokenCount = 5,
            TotalTokenCount = 145,
            AdditionalCounts = new AdditionalPropertiesDictionary<long> { [GeminiUsage.ToolUsePromptKey] = 30 }
        });

        counted.InputTokenCount.Should().Be(130);
        counted.OutputTokenCount.Should().Be(15);
        counted.TotalTokenCount.Should().Be(145);
    }

    [Fact]
    public void CountsThatAlreadyHoldTheThinking_AreLeftAlone()
    {
        // A total of input + output says the output holds the thinking already (a client that follows the abstraction).
        var already = new UsageDetails { InputTokenCount = 100, OutputTokenCount = 260, ReasoningTokenCount = 250, TotalTokenCount = 360 };
        GeminiUsage.Counted(already).Should().BeSameAs(already);
        var plain = new UsageDetails { InputTokenCount = 100, OutputTokenCount = 10, TotalTokenCount = 110 };
        GeminiUsage.Counted(plain).Should().BeSameAs(plain);
        // Without a total, the reported thinking is added (Google.GenAI's mapping).
        GeminiUsage.Counted(new UsageDetails { OutputTokenCount = 10, ReasoningTokenCount = 250 }).OutputTokenCount.Should().Be(260);
        GeminiUsage.Counted(new UsageDetails { ReasoningTokenCount = 250 }).OutputTokenCount.Should().Be(250);
    }

    private static IChatClient Sdk(HttpMessageHandler handler) =>
        new Google.GenAI.Client(vertexAI: false, apiKey: "k",
                httpOptions: new Google.GenAI.Types.HttpOptions { BaseUrl = "http://gemini.test/" },
                clientOptions: new Google.GenAI.Types.ClientOptions { HttpClientFactory = () => new HttpClient(handler) })
            .AsIChatClient("gemini-test");

    /// <summary>Answers <see cref="Answer"/>, or a stream of two chunks whose last one carries the usage.</summary>
    private sealed class GeminiHandler : HttpMessageHandler
    {
        /// <summary>The last request's body.</summary>
        public string? Request { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Request = await request.Content!.ReadAsStringAsync(cancellationToken);
            if (request.RequestUri!.AbsolutePath.EndsWith(":streamGenerateContent", StringComparison.Ordinal))
            {
                const string first = """{"candidates":[{"content":{"role":"model","parts":[{"text":"h"}]}}],"modelVersion":"gemini-test"}""";
                const string last = """{"candidates":[{"content":{"role":"model","parts":[{"text":"i"}]},"finishReason":"STOP"}],"usageMetadata":""" +
                                    Usage + ""","modelVersion":"gemini-test"}""";
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent($"data: {first}\r\n\r\ndata: {last}\r\n\r\n", Encoding.UTF8, "text/event-stream")
                };
            }
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(Answer, Encoding.UTF8, "application/json")
            };
        }
    }
}
