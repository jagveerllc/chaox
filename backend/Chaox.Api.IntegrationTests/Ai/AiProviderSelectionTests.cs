using Chaox.Application.Ai.Agent;
using Chaox.Application.Runs.Llm;
using Chaox.Infrastructure.Ai;
using FluentAssertions;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Ai;

public class AiProviderSelectionTests
{
    [Theory]
    [InlineData("gemini", "GeminiUsage", "GeminiThinking")]
    [InlineData("openai", "OpenAIChatClient", "OpenAIChatClient")]
    [InlineData("anthropic", "AnthropicPromptCaching", "AnthropicPromptCaching")]
    public void EachProvider_HasItsSdksClient_AndOneForEachModel(string provider, string agent, string runs)
    {
        using var services = Build(new()
        {
            ["Ai:Provider"] = provider,
            ["Ai:ApiKey"] = "k",
            ["Ai:Model"] = "model-a",
            ["Ai:BaseUrl"] = "http://localhost:11434/v1"
        });

        // Building the SDK's client needs no network.
        var agents = Clients(services.GetRequiredService<IChatClient>());
        var first = agents.For("model-a");
        first.GetType().Name.Should().Be(agent);
        first.GetService<ChatClientMetadata>()!.DefaultModelId.Should().Be("model-a");
        agents.For("model-a").Should().BeSameAs(first);
        agents.For("model-b").GetService<ChatClientMetadata>()!.DefaultModelId.Should().Be("model-b");

        var run = Clients(services.GetRequiredKeyedService<IChatClient>(RunLlmModel.ChatClientKey)).For("model-a");
        run.GetType().Name.Should().Be(runs);
        if (first is AnthropicPromptCaching conversation && run is AnthropicPromptCaching prompt)
        {
            conversation.CachesConversation.Should().BeTrue("the agent's calls repeat the conversation so far");
            prompt.CachesConversation.Should().BeFalse("a run's cx.llm() call is one prompt, sent once");
        }
    }

    [Fact]
    public void OpenAi_NeedsNoKey()
    {
        using var services = Build(new() { ["Ai:Provider"] = "openai", ["Ai:Model"] = "local", ["Ai:BaseUrl"] = "http://localhost:11434/v1" });

        Clients(services.GetRequiredService<IChatClient>()).For("local").Should().NotBeNull();
    }

    [Fact]
    public async Task WithoutAProvider_ARequestSaysSo()
    {
        using var services = Build(new());

        var act = () => services.GetRequiredService<IChatClient>().GetResponseAsync("Hi", new ChatOptions { ModelId = "any" });

        await act.Should().ThrowAsync<FeatureDisabledException>();
    }

    [Theory]
    [InlineData("MaxModelCalls", "0")]
    [InlineData("MaxOutputTokens", "0")]
    [InlineData("MaxRunSteps", "0")]
    [InlineData("TimeBudgetSeconds", "10")]
    [InlineData("MaxToolCalls", "201")]
    [InlineData("MaxSweepRuns", "0")]
    [InlineData("MaxSweepRuns", "100001")]
    public void ALimitOfTheAgentOutOfRange_FailsValidation(string key, string value)
    {
        using var services = Build(new() { [$"Ai:Agent:{key}"] = value });

        var act = () => services.GetRequiredService<IOptions<AgentOptions>>().Value;

        act.Should().Throw<OptionsValidationException>().Which.Message.Should().Contain($"Ai:Agent:{key}");
    }
    [Theory]
    [InlineData("1", "60", "64 x 60 = 3840 seconds", "at most 4,")]
    [InlineData("8", "60", "8 x 60 = 480 seconds", "at most 33,")]
    [InlineData("16", "76", "4 x 76 = 304 seconds", "at most 67,")]
    // Within the cloudrunner's 300 seconds, but with no time left for admitting the batch and answering.
    [InlineData("16", "75", "4 x 75 = 300 seconds", "at most 67,")]
    [InlineData("16", "68", "4 x 68 = 272 seconds", "at most 67,")]
    [InlineData("2", "9", "32 x 9 = 288 seconds", "at most 8,")]
    [InlineData("16", "67", "", null)]
    [InlineData("16", "60", "", null)]
    [InlineData("63", "120", "", null)]
    [InlineData("1", "4", "", null)]
    [InlineData("64", "120", "", null)]
    public void ABatchMustAnswerWithinTheCloudRunnersWait_WithHeadroom(string concurrency, string timeout, string took, string? hint)
    {
        // Whatever the provider: Ai:Llm's limits are checked even while AI is off.
        using var services = Build(new() { ["Ai:Llm:MaxConcurrency"] = concurrency, ["Ai:Llm:TimeoutSeconds"] = timeout });

        var act = () => services.GetRequiredService<IOptions<LlmOptions>>().Value;

        if (hint is null)
        {
            act.Should().NotThrow("ceil(64 / MaxConcurrency) x TimeoutSeconds is within 270 seconds: the cloudrunner's 300 less 30 of headroom");
            return;
        }
        act.Should().Throw<OptionsValidationException>().Which.Message.Should()
            .Contain("Ai:Llm:TimeoutSeconds").And.Contain("Ai:Llm:MaxConcurrency").And.Contain(took)
            .And.Contain("more than the 270 seconds its model calls may take (300 the cloudrunner waits, less 30")
            .And.Contain(hint);
    }

    [Fact]
    public void TheDefaultLlmLimitsLeaveTheHeadroom()
    {
        using var services = Build(new());

        var llm = services.GetRequiredService<IOptions<LlmOptions>>().Value;

        ((64 + llm.MaxConcurrency - 1) / llm.MaxConcurrency * llm.TimeoutSeconds).Should().BeLessThanOrEqualTo(LlmOptions.BatchBudgetSeconds);
        LlmOptions.BatchBudgetSeconds.Should().Be(LlmOptions.CloudRunnerBatchSeconds - LlmOptions.BatchHeadroomSeconds).And.Be(270);
    }

    private static ModelChatClients Clients(IChatClient client) => (ModelChatClients)client;

    private static ServiceProvider Build(Dictionary<string, string?> settings)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        return new ServiceCollection()
            .AddLogging()
            .AddChaoxAi(configuration)
            .BuildServiceProvider();
    }
}
