using Chaox.Application.Runs.Llm;
using Jagveer.Platform.Runtime.Ai;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Application.Tests.Runs;

public sealed class LlmModelTests
{
    [Theory]
    [InlineData(null, true)]
    [InlineData("", true)]
    [InlineData("default", true)]
    [InlineData("weighted", true)]
    [InlineData("Weighted", false)]
    [InlineData("not-offered", false)]
    [InlineData("bad id", false)]
    public void RequireAnExactConfiguredModel(string? id, bool allowed)
    {
        var validator = new LlmOptionsValidator(Options.Create(new AiOptions
        {
            Model = "default",
            Models = [new() { Id = "weighted", UsageMultiplier = 5 }, new() { Id = "bad id" }]
        }));
        Assert.Equal(allowed, validator.Validate(null, new LlmOptions { Model = id }).Succeeded);
    }
}
