// index.js
// Discord.js v14 giveaway bot — shows 2x entries on the embed while tracking real entries under the hood.
//
// ENV (create a .env next to this file):
//   DISCORD_TOKEN=your_bot_token
//   CLIENT_ID=your_application_id
//   GUILD_ID=optional_for_guild_commands   # recommended for testing
//   STAFF_ROLE_ID=123456789012345678       # <— only this role (or admins if you enable the optional bypass) can /gstart

import 'dotenv/config';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionsBitField,
} from 'discord.js';

// --------------------------- Config ---------------------------
const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID; // If set, registers commands guild-scoped (faster)
const STAFF_ROLE_ID = process.env.STAFF_ROLE_ID;

// Multiplier ONLY for what we *display*.
const DISPLAY_MULTIPLIER = 2;

// --------------------------- Utilities ------------------------
function parseDuration(str) {
  // Accepts "30s", "10m", "2h", "1d"
  if (!str || typeof str !== 'string') return null;
  const m = str.trim().toLowerCase().match(/^(\d+)\s*([smhd])$/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = m[2];
  const multipliers = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return n * multipliers[unit];
}

function formatEndsAt(ts) {
  const unix = Math.floor(ts / 1000);
  return `<t:${unix}:R> (<t:${unix}:F>)`;
}

function pickRandom(array) {
  return array[Math.floor(Math.random() * array.length)];
}

// --------------------------- State ---------------------------
// Track active giveaways by messageId
const giveaways = new Map();
// giveaways.set(messageId, { channelId, prize, hostId, endsAt, entrants: Set<userId>, timeout })

async function registerCommands() {
  const commands = [
    new SlashCommandBuilder()
      .setName('gstart')
      .setDescription('Start a giveaway.')
      .addStringOption(o =>
        o.setName('duration').setDescription('e.g. 30m, 2h, 1d').setRequired(true)
      )
      .addStringOption(o =>
        o.setName('prize').setDescription('What is the prize?').setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName('gend')
      .setDescription('End a giveaway early.')
      .addStringOption(o =>
        o
          .setName('message_id')
          .setDescription('The giveaway message ID to end')
          .setRequired(true)
      ),
  ].map(c => c.toJSON());

  const rest = new REST({ version: '10' }).setToken(TOKEN);

  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log('✅ Registered guild commands');
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('✅ Registered global commands (may take up to an hour to appear)');
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message],
});

// --------------------------- UI Builders ---------------------
function buildButtons(messageId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`g_enter:${messageId}`).setStyle(ButtonStyle.Success).setLabel('🎉 Enter'),
    new ButtonBuilder().setCustomId(`g_leave:${messageId}`).setStyle(ButtonStyle.Secondary).setLabel('🚪 Leave'),
    new ButtonBuilder().setCustomId(`g_end:${messageId}`).setStyle(ButtonStyle.Danger).setLabel('⏹ End')
  );
}

function buildEmbed({ prize, hostId, endsAt, entrantsCount }) {
  const displayed = entrantsCount * DISPLAY_MULTIPLIER;
  return new EmbedBuilder()
    .setTitle('🎁 Giveaway')
    .setDescription(`**Prize:** ${prize}`)
    .addFields(
      { name: 'Host', value: `<@${hostId}>`, inline: true },
      { name: 'Ends', value: formatEndsAt(endsAt), inline: true },
      { name: 'Entries', value: `${displayed.toLocaleString()}`, inline: true },
    )
    .setFooter({ text: 'Displayed entries are shown x2; real entries decide the winner.' });
}

async function updateGiveawayMessage(message, data) {
  const embed = buildEmbed({
    prize: data.prize,
    hostId: data.hostId,
    endsAt: data.endsAt,
    entrantsCount: data.entrants.size,
  });
  const row = buildButtons(message.id);
  await message.edit({ embeds: [embed], components: [row] });
}

// --------------------------- Ending Logic --------------------
async function endGiveaway(messageId, reason = 'Ended') {
  const data = giveaways.get(messageId);
  if (!data) return;

  clearTimeout(data.timeout);
  giveaways.delete(messageId);

  const channel = await client.channels.fetch(data.channelId).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildText) return;

  const message = await channel.messages.fetch(messageId).catch(() => null);
  const entrants = [...data.entrants];

  const embed = new EmbedBuilder()
    .setTitle('🎁 Giveaway Ended')
    .addFields(
      { name: 'Prize', value: data.prize, inline: true },
      { name: 'Host', value: `<@${data.hostId}>`, inline: true },
      { name: 'Entrants (real)', value: `${entrants.length}`, inline: true },
    )
    .setFooter({ text: reason });

  let content;
  if (entrants.length === 0) {
    content = 'No valid entrants. No winner this time.';
  } else {
    const winnerId = pickRandom(entrants);
    content = `🎉 **Winner:** <@${winnerId}> — Congratulations!`;
  }

  if (message) {
    await message.edit({ components: [] }).catch(() => {});
  }

  await channel.send({ content, embeds: [embed] }).catch(() => {});
}

// --------------------------- Client Events -------------------
client.once('ready', () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
});

client.on('interactionCreate', async (interaction) => {
  try {
    // ------------------ Slash Commands ------------------
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'gstart') {
        // Staff-only check
        const member = await interaction.guild.members.fetch(interaction.user.id);
        // If you want admins to bypass, include the second condition
        const isStaff = STAFF_ROLE_ID && member.roles.cache.has(STAFF_ROLE_ID);
        const isAdmin = member.permissions.has(PermissionsBitField.Flags.ManageGuild); // optional bypass
        if (!isStaff && !isAdmin) {
          return interaction.reply({
            content: '🚫 Only staff members can start giveaways.',
            ephemeral: true,
          });
        }

        // DEFER FIRST (prevents Unknown interaction 10062)
        await interaction.deferReply({ ephemeral: true });

        const durationStr = interaction.options.getString('duration', true);
        const prize = interaction.options.getString('prize', true);
        const ms = parseDuration(durationStr);

        if (!ms || ms < 5000) {
          return interaction.editReply('❌ Invalid duration. Use formats like `30s`, `10m`, `2h`, `1d`.');
        }

        const endsAt = Date.now() + ms;
        const hostId = interaction.user.id;

        const embed = buildEmbed({
          prize,
          hostId,
          endsAt,
          entrantsCount: 0,
        });

        const msg = await interaction.channel.send({
          embeds: [embed],
          components: [buildButtons('pending')],
        });

        const row = buildButtons(msg.id);
        await msg.edit({ components: [row] });

        const timeout = setTimeout(() => endGiveaway(msg.id, 'Time expired'), ms);
        giveaways.set(msg.id, {
          channelId: msg.channel.id,
          prize,
          hostId,
          endsAt,
          entrants: new Set(),
          timeout,
        });

        return interaction.editReply(`✅ Giveaway started for **${prize}** — ends ${formatEndsAt(endsAt)}.\nMessage: ${msg.url}`);
      }

      if (interaction.commandName === 'gend') {
        await interaction.deferReply({ ephemeral: true });

        const messageId = interaction.options.getString('message_id', true);
        const data = giveaways.get(messageId);
        if (!data) {
          return interaction.editReply('❌ I could not find an active giveaway with that message ID.');
        }

        // Only host or user with ManageGuild can end
        const member = await interaction.guild.members.fetch(interaction.user.id);
        const canEnd =
          interaction.user.id === data.hostId ||
          member.permissions.has(PermissionsBitField.Flags.ManageGuild);
        if (!canEnd) {
          return interaction.editReply('❌ Only the host or a user with **Manage Server** can end this giveaway.');
        }

        await endGiveaway(messageId, `Ended early by <@${interaction.user.id}>`);
        return interaction.editReply('⏹ Giveaway ended.');
      }

      return; // end slash commands
    }

    // ------------------ Buttons ------------------
    if (interaction.isButton()) {
      const [kind, messageId] = interaction.customId.split(':');
      const data = giveaways.get(messageId);
      if (!data) {
        return interaction.reply({ content: '❌ This giveaway is no longer active.', ephemeral: true });
      }

      if (kind === 'g_enter') {
        await interaction.deferReply({ ephemeral: true });

        if (Date.now() >= data.endsAt) {
          return interaction.editReply('⏳ This giveaway already ended.');
        }
        if (data.entrants.has(interaction.user.id)) {
          return interaction.editReply('ℹ️ You are already entered.');
        }

        data.entrants.add(interaction.user.id);

        try {
          const channel = await client.channels.fetch(data.channelId);
          const msg = await channel.messages.fetch(messageId).catch(() => null);
          if (msg) await updateGiveawayMessage(msg, data);
        } catch {}

        return interaction.editReply('🎉 You have entered the giveaway!');
      }

      if (kind === 'g_leave') {
        await interaction.deferReply({ ephemeral: true });

        if (!data.entrants.has(interaction.user.id)) {
          return interaction.editReply('ℹ️ You are not entered.');
        }
        data.entrants.delete(interaction.user.id);

        try {
          const channel = await client.channels.fetch(data.channelId);
          const msg = await channel.messages.fetch(messageId).catch(() => null);
          if (msg) await updateGiveawayMessage(msg, data);
        } catch {}

        return interaction.editReply('🚪 Left the giveaway.');
      }

      if (kind === 'g_end') {
        await interaction.deferReply({ ephemeral: true });

        const member = await interaction.guild.members.fetch(interaction.user.id);
        const canEnd =
          interaction.user.id === data.hostId ||
          member.permissions.has(PermissionsBitField.Flags.ManageGuild);
        if (!canEnd) {
          return interaction.editReply('❌ Only the host or a user with **Manage Server** can end this giveaway.');
        }

        await endGiveaway(messageId, `Ended early by <@${interaction.user.id}>`);
        return interaction.editReply('⏹ Giveaway ended.');
      }
    }
  } catch (err) {
    console.error('interaction error:', err);
    try {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.reply({ content: '⚠️ An error occurred while handling that interaction.', ephemeral: true });
      } else {
        await interaction.followUp({ content: '⚠️ An error occurred while handling that interaction.', ephemeral: true });
      }
    } catch {}
  }
});

// --------------------------- Boot ----------------------------
(async () => {
  if (!TOKEN || !CLIENT_ID) {
    console.error('Missing DISCORD_TOKEN or CLIENT_ID in .env');
    process.exit(1);
  }
  await registerCommands();
  await client.login(TOKEN);
})();

// (Optional) Join/leave logger to diagnose unexpected leaves
client.on('guildCreate', (guild) => {
  console.log(`[JOIN] ${guild.name} (${guild.id}) — memberCount=${guild.memberCount}`);
});
client.on('guildDelete', (guild) => {
  console.log(`[LEAVE] ${guild.name} (${guild.id})`);
});
